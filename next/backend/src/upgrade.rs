//! HTTP Upgrade 透传（WebSocket 等）：控制面照常走封禁/站点/规则/WAF，
//! 命中后把连接交给这里做一次 101 握手并双向拷贝字节。
//!
//! 旧实现（`rust/` 五进程）只把 `upgrade` 当逐跳头剥掉，WebSocket 必然握手失败；
//! 这里补上真正的隧道。

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use tokio::io::{AsyncRead, AsyncWrite};

use crate::models::Site;
use crate::proxy::is_hop_by_hop;

/// 上游连接：明文 TCP 与 TLS 统一成一种类型交给 hyper。
trait UpstreamIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> UpstreamIo for T {}

/// 请求是不是一次协议升级（WebSocket 等）。
pub fn is_upgrade(headers: &HeaderMap) -> bool {
    let wants_upgrade = headers
        .get(header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            v.split(',')
                .any(|s| s.trim().eq_ignore_ascii_case("upgrade"))
        })
        .unwrap_or(false);
    wants_upgrade && headers.contains_key(header::UPGRADE)
}

/// 升级握手要保留的逐跳头（其余逐跳头照旧剥掉）。
fn keep_for_upgrade(name: &str) -> bool {
    matches!(name, "connection" | "upgrade")
}

/// 建立到上游的隧道，返回给客户端的 101 响应；失败时返回 502。
pub async fn tunnel(
    parts: &axum::http::request::Parts,
    site: &Site,
    client_upgrade: OnUpgrade,
) -> Response<Body> {
    match tunnel_inner(parts, site, client_upgrade).await {
        Ok(resp) => resp,
        Err(e) => {
            tracing::warn!("升级透传失败（{}）：{e}", site.name);
            let body = serde_json::json!({ "error": "upstream_upgrade_failed" }).to_string();
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .body(Body::from(body))
                .unwrap_or_else(|_| Response::new(Body::empty()))
        }
    }
}

async fn tunnel_inner(
    parts: &axum::http::request::Parts,
    site: &Site,
    client_upgrade: OnUpgrade,
) -> anyhow::Result<Response<Body>> {
    let tcp = TcpStream::connect((site.upstream_host.as_str(), site.upstream_port as u16)).await?;
    tcp.set_nodelay(true).ok();

    let mut path = site.upstream_path.trim_end_matches('/').to_string();
    path.push_str(parts.uri.path());
    if let Some(q) = parts.uri.query() {
        path.push('?');
        path.push_str(q);
    }

    // https 上游走 rustls（webpki 根），http 上游直接明文；两条路径统一装箱成同一种 IO
    let io: Box<dyn UpstreamIo> = if site.upstream_scheme == "https" {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        #[allow(deprecated)]
        let cfg = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let connector = tokio_rustls::TlsConnector::from(Arc::new(cfg));
        let server_name = rustls::pki_types::ServerName::try_from(site.upstream_host.clone())
            .map_err(|_| anyhow::anyhow!("上游域名非法：{}", site.upstream_host))?;
        Box::new(connector.connect(server_name, tcp).await?)
    } else {
        Box::new(tcp)
    };
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io)).await?;

    // 低层 client 的 Connection Future 会把升级判定为“手动升级”并报错，
    // 必须用 without_shutdown 驱动连接，才能把底下的 IO 拿回来做隧道。
    let (io_tx, io_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        match conn.without_shutdown().await {
            Ok(parts) => {
                let _ = io_tx.send(parts);
            }
            Err(e) => tracing::debug!("上游连接结束：{e}"),
        }
    });

    // 握手请求：保留 Connection/Upgrade 与 Sec-WebSocket-*，其余逐跳头剥掉
    let mut req = Request::builder()
        .method(parts.method.clone())
        .uri(path)
        .body(Body::empty())?;
    {
        let h = req.headers_mut();
        for (k, v) in parts.headers.iter() {
            let name = k.as_str();
            if name == "host" || (is_hop_by_hop(name) && !keep_for_upgrade(name)) {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
        // 上游按原 Host 做虚拟主机路由，与 X-Forwarded-Host 保持一致
        if let Some(v) = parts.headers.get(header::HOST) {
            h.insert(header::HOST, v.clone());
        }
        h.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static(if site.upstream_scheme == "https" {
                "https"
            } else {
                "http"
            }),
        );
    }

    let resp = sender.send_request(req).await?;

    // 上游拒绝升级（400/404…）：把响应原样转回客户端，不做隧道
    if resp.status() != StatusCode::SWITCHING_PROTOCOLS {
        let (parts, incoming) = resp.into_parts();
        let mut out = Response::builder().status(parts.status);
        let h = out.headers_mut().unwrap();
        for (k, v) in parts.headers.iter() {
            if is_hop_by_hop(k.as_str()) {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
        return Ok(out.body(Body::new(incoming))?);
    }

    let (parts, _) = resp.into_parts();
    let mut out = Response::builder().status(StatusCode::SWITCHING_PROTOCOLS);
    {
        let h = out.headers_mut().unwrap();
        for (k, v) in parts.headers.iter() {
            if is_hop_by_hop(k.as_str()) && !keep_for_upgrade(k.as_str()) {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
    }
    let out = out.body(Body::empty())?;

    // 101 回到客户端后两端才算升级完成，随后纯字节对拷直到任一端关闭
    tokio::spawn(async move {
        let client = match client_upgrade.await {
            Ok(c) => c,
            Err(e) => {
                tracing::debug!("客户端升级未完成：{e}");
                return;
            }
        };
        let upstream = match io_rx.await {
            Ok(parts) => parts,
            Err(e) => {
                tracing::debug!("上游升级未完成：{e}");
                return;
            }
        };
        let mut client = TokioIo::new(client);
        // 上游可能已经把第一帧和 101 一起发出来了，先补发给客户端
        if !upstream.read_buf.is_empty() {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut client, &upstream.read_buf).await;
        }
        let mut upstream = upstream.io.into_inner();
        match tokio::io::copy_bidirectional(&mut client, &mut upstream).await {
            Ok((up, down)) => tracing::debug!("升级隧道关闭：上行 {up}B 下行 {down}B"),
            Err(e) => tracing::debug!("升级隧道中断：{e}"),
        }
    });

    Ok(out)
}
