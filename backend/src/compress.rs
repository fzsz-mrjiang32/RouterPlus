//! 边缘压缩：回源响应在引擎侧按 `Accept-Encoding` 协商 gzip / brotli。
//!
//! 只处理「完整可缓冲、无 Content-Encoding、体积够大」的文本类响应；
//! 流式响应、分段响应、已压缩响应一律原样透传。缓存里存的是未压缩的原文，
//! 压缩发生在出站前，所以同一份缓存能服务不同 Accept-Encoding 的客户端。

use std::io::Write;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Response, StatusCode};

use crate::state::AppState;

/// 支持的编码，按偏好排序（brotli 通常更小）
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Encoding {
    Brotli,
    Gzip,
}

impl Encoding {
    fn as_str(self) -> &'static str {
        match self {
            Encoding::Brotli => "br",
            Encoding::Gzip => "gzip",
        }
    }
}

/// 从 `Accept-Encoding` 里按 q 值挑一个我们能做的编码；都不支持则 None。
///
/// 规则（与 RFC 9110 一致的最小实现）：
/// - `q=0` 表示明确拒绝；
/// - `*` 只作用于没有显式列出的编码；
/// - 同分时优先 brotli（体积更小）。
pub fn negotiate(headers: &HeaderMap) -> Option<Encoding> {
    let raw = headers.get(header::ACCEPT_ENCODING)?.to_str().ok()?;
    let mut br: Option<f32> = None;
    let mut gzip: Option<f32> = None;
    let mut wildcard: Option<f32> = None;
    for item in raw.split(',') {
        let mut parts = item.split(';');
        let token = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        if token.is_empty() {
            continue;
        }
        let mut q = 1.0f32;
        for param in parts {
            if let Some(v) = param.trim().strip_prefix("q=") {
                q = v.trim().parse::<f32>().unwrap_or(0.0);
            }
        }
        let q = if q.is_finite() {
            q.clamp(0.0, 1.0)
        } else {
            0.0
        };
        match token.as_str() {
            "br" => br = Some(br.map_or(q, |old: f32| old.max(q))),
            "gzip" | "x-gzip" => gzip = Some(gzip.map_or(q, |old: f32| old.max(q))),
            "*" => wildcard = Some(wildcard.map_or(q, |old: f32| old.max(q))),
            _ => {}
        }
    }
    let br_q = br.or(wildcard).unwrap_or(0.0);
    let gzip_q = gzip.or(wildcard).unwrap_or(0.0);
    if br_q <= 0.0 && gzip_q <= 0.0 {
        return None;
    }
    if br_q >= gzip_q {
        Some(Encoding::Brotli)
    } else {
        Some(Encoding::Gzip)
    }
}

fn is_compressible(content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.starts_with("text/")
        || ct.contains("json")
        || ct.contains("javascript")
        || ct.contains("xml")
        || ct.contains("svg")
        || ct.contains("font/ttf")
        || ct.contains("font/otf")
}

pub fn compress(body: &[u8], encoding: Encoding) -> std::io::Result<Vec<u8>> {
    match encoding {
        Encoding::Gzip => {
            let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            enc.write_all(body)?;
            enc.finish()
        }
        Encoding::Brotli => {
            let mut out = Vec::new();
            let params = brotli::enc::BrotliEncoderParams {
                quality: 5,
                lgwin: 22,
                ..Default::default()
            };
            {
                let mut writer = brotli::CompressorWriter::with_params(&mut out, 4096, &params);
                writer.write_all(body)?;
            }
            Ok(out)
        }
    }
}

/// 出站压缩：不满足条件就原样返回。
pub async fn maybe_compress(
    st: &AppState,
    req_headers: &HeaderMap,
    resp: Response<Body>,
) -> Response<Body> {
    if !st.cfg.compression_enabled || resp.status() != StatusCode::OK {
        return resp;
    }
    let headers = resp.headers();
    if headers.contains_key(header::CONTENT_ENCODING) || headers.contains_key(header::CONTENT_RANGE)
    {
        return resp;
    }
    if headers
        .get(header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_ascii_lowercase().contains("no-transform"))
        .unwrap_or(false)
    {
        return resp;
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_compressible(content_type) {
        return resp;
    }
    let Some(encoding) = negotiate(req_headers) else {
        return resp;
    };
    let limit = st.rt().cache_max_body_bytes;
    let Some(len) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
    else {
        return resp;
    };
    if len < st.cfg.compression_min_bytes || len > limit {
        return resp;
    }

    let (parts, body) = resp.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, limit).await else {
        return Response::from_parts(parts, Body::empty());
    };
    let compressed = match compress(&bytes, encoding) {
        Ok(c) => c,
        Err(_) => return Response::from_parts(parts, Body::from(bytes)),
    };
    // 压不动就别压（小报文或高熵内容）
    if compressed.len() >= bytes.len() {
        let mut out = Response::from_parts(parts, Body::from(bytes));
        out.headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        return out;
    }

    let mut out = Response::builder()
        .status(StatusCode::OK)
        .body(Body::from(compressed.clone()))
        .unwrap_or_else(|_| Response::new(Body::empty()));
    {
        let h = out.headers_mut();
        for (k, v) in parts.headers.iter() {
            if k == header::CONTENT_LENGTH {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
        h.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static(encoding.as_str()),
        );
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        h.insert("x-compressed", HeaderValue::from_static(encoding.as_str()));
        if let Ok(v) = HeaderValue::from_str(&compressed.len().to_string()) {
            h.insert(header::CONTENT_LENGTH, v);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    #[test]
    fn negotiates_brotli_before_gzip() {
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "gzip, deflate, br")])),
            Some(Encoding::Brotli)
        );
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "gzip")])),
            Some(Encoding::Gzip)
        );
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "identity")])),
            None
        );
    }

    #[test]
    fn q_values_decide_encoding() {
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "br;q=0.1, gzip;q=1.0")])),
            Some(Encoding::Gzip)
        );
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "br;q=1.0, gzip;q=0.2")])),
            Some(Encoding::Brotli)
        );
        // 同分优先 brotli
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "gzip, br")])),
            Some(Encoding::Brotli)
        );
    }

    #[test]
    fn wildcard_applies_only_to_unlisted_encodings() {
        // 明说 br;q=0，就不能因为 * 又把它选回来
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "*;q=1, br;q=0")])),
            Some(Encoding::Gzip)
        );
        // 只给 * 时，br/gzip 都可接受，按偏好选 br
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "*")])),
            Some(Encoding::Brotli)
        );
        // * 被拒且没有其它编码
        assert_eq!(negotiate(&headers(&[("accept-encoding", "*;q=0")])), None);
        // 显式 gzip 覆盖 *;q=0
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "*;q=0, gzip;q=0.5")])),
            Some(Encoding::Gzip)
        );
    }

    #[test]
    fn respects_q_zero() {
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "br;q=0, gzip")])),
            Some(Encoding::Gzip)
        );
        assert_eq!(
            negotiate(&headers(&[("accept-encoding", "gzip;q=0")])),
            None
        );
    }

    #[test]
    fn roundtrip_gzip_and_brotli() {
        let text = "hello ".repeat(200);
        let gz = compress(text.as_bytes(), Encoding::Gzip).unwrap();
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&gz[..])
            .read_to_end(&mut out)
            .unwrap();
        assert_eq!(out, text.as_bytes());

        let br = compress(text.as_bytes(), Encoding::Brotli).unwrap();
        let mut out = Vec::new();
        brotli::Decompressor::new(&br[..], 4096)
            .read_to_end(&mut out)
            .unwrap();
        assert_eq!(out, text.as_bytes());
    }
}
