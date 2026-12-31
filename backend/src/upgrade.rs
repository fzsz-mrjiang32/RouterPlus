//! HTTP Upgrade 透传（WebSocket 等）：控制面照常走封禁/站点/规则/WAF，
//! 命中后把连接交给这里做一次 101 握手并双向拷贝字节。
//!
//! 旧实现（`rust/` 五进程）只把 `upgrade` 当逐跳头剥掉，WebSocket 必然握手失败；
//! 这里补上真正的隧道。

use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use tokio::io::{AsyncRead, AsyncWrite};

use crate::models::Site;
use crate::proxy::is_hop_by_hop;
use crate::state::AppState;
use crate::store;
use crate::traffic::TrafficEvent;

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
    st: &Arc<AppState>,
    parts: &axum::http::request::Parts,
    site: &Site,
    client_upgrade: OnUpgrade,
    ip: IpAddr,
    ua: &str,
) -> Response<Body> {
    match tunnel_inner(st, parts, site, client_upgrade, ip, ua).await {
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
    st: &Arc<AppState>,
    parts: &axum::http::request::Parts,
    site: &Site,
    client_upgrade: OnUpgrade,
    ip: IpAddr,
    ua: &str,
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

    // 握手请求：保留 Connection/Upgrade 与 Sec-WebSocket-*，其余逐跳头剥掉。
    // 来源信息与普通 HTTP 路径同一口径（S-03 / S-04）：客户端自带的
    // X-Forwarded-* / X-Real-IP / Forwarded 一律丢弃，由本进程按真实客户端重写。
    let mut req = Request::builder()
        .method(parts.method.clone())
        .uri(path)
        .body(Body::empty())?;
    // 入口 scheme 与完整 Host：客户端怎么进来的就怎么说，与上游 scheme 无关
    let client_scheme = if parts.extensions.get::<crate::state::TlsInfo>().is_some() {
        "https"
    } else {
        "http"
    };
    let full_host = parts
        .headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| parts.uri.authority().map(|a| a.to_string()))
        .unwrap_or_default();
    {
        let h = req.headers_mut();
        for (k, v) in parts.headers.iter() {
            let name = k.as_str();
            if name == "host"
                || name == "x-forwarded-for"
                || name == "x-real-ip"
                || name == "x-forwarded-proto"
                || name == "x-forwarded-host"
                || name == "forwarded"
                || (is_hop_by_hop(name) && !keep_for_upgrade(name))
            {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
        // 上游按原 Host 做虚拟主机路由，与 X-Forwarded-Host 保持一致
        if let Some(v) = parts.headers.get(header::HOST) {
            h.insert(header::HOST, v.clone());
        }
        if let Ok(v) = HeaderValue::from_str(&full_host) {
            h.insert(HeaderName::from_static("x-forwarded-host"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&ip.to_string()) {
            h.insert(HeaderName::from_static("x-real-ip"), v.clone());
            h.insert(HeaderName::from_static("x-forwarded-for"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&crate::proxy::forwarded_value(ip, client_scheme)) {
            h.insert(HeaderName::from_static("forwarded"), v);
        }
        h.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static(client_scheme),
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

    let (resp_parts, _) = resp.into_parts();
    let mut out = Response::builder().status(StatusCode::SWITCHING_PROTOCOLS);
    {
        let h = out.headers_mut().unwrap();
        for (k, v) in resp_parts.headers.iter() {
            if is_hop_by_hop(k.as_str()) && !keep_for_upgrade(k.as_str()) {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
    }
    let out = out.body(Body::empty())?;

    // 登记「进行中」的会话：前端据此把活着的连接置顶，并看实时字节数
    let session = st.ws.open(
        parts
            .headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default(),
        parts.uri.path(),
        &ip.to_string(),
        ua,
        Some(site.id),
    );
    let st2 = st.clone();
    let site_id = site.id;
    let session_id = session.id;
    // 入口地址与 TLS 版本：与普通请求保持同一口径（upgrade 也要能解释怎么进来的）
    let scheme = client_scheme;
    let tls_version = parts
        .extensions
        .get::<crate::state::TlsInfo>()
        .map(|t| t.version.clone())
        .unwrap_or_default();
    let proxy_addr = format!(
        "{scheme}://{}",
        parts
            .headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    );
    let host = session.host.clone();
    let path = session.path.clone();
    let ua2 = ua.to_string();
    let session_for_copy = session.clone();
    let up_ctr2 = session.up.clone();
    let down_ctr2 = session.down.clone();
    let registry = st.ws.clone();

    // 101 回到客户端后两端才算升级完成，随后纯字节对拷直到任一端关闭
    tokio::spawn(async move {
        let client = match client_upgrade.await {
            Ok(c) => c,
            Err(e) => {
                tracing::debug!("客户端升级未完成：{e}");
                registry.close(session_id);
                return;
            }
        };
        let upstream = match io_rx.await {
            Ok(parts) => parts,
            Err(e) => {
                tracing::debug!("上游升级未完成：{e}");
                registry.close(session_id);
                return;
            }
        };
        let mut client = TokioIo::new(client);
        // 上游可能已经把第一帧和 101 一起发出来了，先补发给客户端
        if !upstream.read_buf.is_empty() {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut client, &upstream.read_buf).await;
            down_ctr2.fetch_add(upstream.read_buf.len() as u64, Ordering::Relaxed);
        }
        let upstream = upstream.io.into_inner();
        let (cr, cw) = tokio::io::split(client);
        let (ur, uw) = tokio::io::split(upstream);
        let a = pump(cr, uw, up_ctr2);
        let b = pump(ur, cw, down_ctr2);
        let _ = tokio::join!(a, b);

        // 会话结束：时长按断开时间算，折算成一条 ws 流量日志
        let elapsed = session_for_copy.started.elapsed().as_millis() as u64;
        let up = session_for_copy.up.load(Ordering::Relaxed);
        let down = session_for_copy.down.load(Ordering::Relaxed);
        trace_tunnel(
            &st2,
            session_id,
            &host,
            &path,
            &ip,
            &ua2,
            site_id,
            elapsed,
            up,
            down,
            &proxy_addr,
            &tls_version,
        );
    });

    Ok(out)
}

/// 把会话登记表的计数器接到实际拷贝上：每读一段就累加，前端轮询能看到实时值。
async fn pump<R, W>(mut reader: R, mut writer: W, ctr: Arc<AtomicU64>) -> std::io::Result<u64>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = vec![0u8; 16 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n]).await?;
        writer.flush().await?;
        total += n as u64;
        ctr.fetch_add(n as u64, Ordering::Relaxed);
    }
    let _ = writer.shutdown().await;
    Ok(total)
}

#[allow(clippy::too_many_arguments)]
fn trace_tunnel(
    st: &Arc<AppState>,
    id: u64,
    host: &str,
    path: &str,
    ip: &IpAddr,
    ua: &str,
    site_id: i64,
    duration_ms: u64,
    up: u64,
    down: u64,
    proxy_addr: &str,
    tls_version: &str,
) {
    st.ws.close(id);
    // 隧道的地理与评分与普通请求同一套口径（环回/私网自动跳过）
    let (geo, _fresh) = st.geo.load().lookup(*ip, store::now());
    let (country, asn) = match geo {
        Some(info) => (info.country, info.asn),
        None => (String::new(), 0),
    };
    let event = TrafficEvent {
        ts: store::now(),
        ip: *ip,
        method: "GET".into(),
        host: host.to_string(),
        path: path.to_string(),
        query: String::new(),
        status: 101,
        bytes_in: up,
        bytes_out: down,
        duration_ms,
        site_id: Some(site_id),
        blocked: false,
        ua: ua.to_string(),
        rule_id: None,
        ws: true,
        proxy_addr: proxy_addr.to_string(),
        tls_version: tls_version.to_string(),
        cache_status: "bypass".into(),
        compressed: String::new(),
        upstream_ms: 0,
        trace_id: crate::traffic::new_trace_id(),
        replayed_from: None,
        country,
        asn,
        bot_score: crate::bot::score(ua, &st.rt().bot_scores()),
        detail: None,
    };
    crate::traffic::emit(&st.traffic_tx, &st.metrics, event);
}
