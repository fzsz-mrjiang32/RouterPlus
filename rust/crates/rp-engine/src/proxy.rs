//! 数据面 HTTP 反向代理 + 连接层闸门。
//!
//! 性能关键路径的顺序是刻意安排的：
//! 1. accept 时先查内存封禁表（二分查找）→ 命中直接丢连接，**不解析 HTTP**；
//! 2. 再查全局/单 IP 并发上限 → 超限立刻 RST，避免连接槽被占满后 accept 队列堆积；
//! 3. 进入 HTTP 解析后：异常检测（限速）→ 规则 → WAF → 回源；
//! 4. 回源有「连接+首字节总预算」与「响应体空闲超时」，上游卡死不会拖住连接槽。
//!
//! 第 1、2 步是这次 DDoS（p95 40s）的直接对策：之前所有连接都会走完 NestJS 中间件链
//! 才被判定，队列一满 p95 就指数级恶化；现在恶意源在 accept 阶段就被丢弃，
//! 且内核态集合生效时连 accept 都到不了。

use crate::anomaly::{AutoBan, EventKind};
use crate::bans::Verdict;
use crate::state::{AppState, HttpClient};
use crate::waf::WafEngine;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue, HOST};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use rp_core::time::now_secs;
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tower::Service;

#[derive(Clone, Copy, Debug)]
pub struct ClientIp(pub IpAddr);

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new().fallback(proxy_handler).with_state(state)
}

pub fn build_admin_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .route("/bans", get(bans))
        .route("/status", get(status))
        .route("/acme/challenge/{token}", get(acme_challenge))
        .with_state(state)
}

/// ACME HTTP-01 挑战应答：CA 访问 /.well-known/acme-challenge/<token> 时，
/// 由部署者把该路径反代到这里。返回精确 keyAuthorization 文本。
async fn acme_challenge(
    State(st): State<Arc<AppState>>,
    axum::extract::Path(token): axum::extract::Path<String>,
) -> Response {
    // token 只允许安全字符，避免被当成 RPC key 注入
    if token.is_empty() || token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return (StatusCode::NOT_FOUND, "").into_response();
    }
    match st.rpc.call_ok("acme.challenge.get", json!({"token": token})).await {
        Ok(res) => {
            let ka = res.get("keyAuthorization").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if ka.is_empty() {
                (StatusCode::NOT_FOUND, "").into_response()
            } else {
                (
                    StatusCode::OK,
                    [(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("text/plain; charset=utf-8"))],
                    ka,
                ).into_response()
            }
        }
        Err(_) => (StatusCode::NOT_FOUND, "").into_response(),
    }
}

async fn health(State(st): State<Arc<AppState>>) -> axum::Json<serde_json::Value> {
    axum::Json(json!({
        "ok": true,
        "service": "engine",
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSec": now_secs() - st.started_at,
        "bans": st.bans.table_len(),
        "sites": st.sites.load().len(),
        "kernelBan": st.bans.kernel_active(),
        "activeConns": st.limiter.active_total(),
        "certs": st.certs.load().len(),
        "httpsListen": st.cfg.engine.https_listen,
    }))
}

async fn metrics(State(st): State<Arc<AppState>>) -> axum::Json<serde_json::Value> {
    axum::Json(st.metrics.snapshot())
}

async fn bans(State(st): State<Arc<AppState>>) -> axum::Json<serde_json::Value> {
    axum::Json(st.bans.snapshot())
}

async fn status(State(st): State<Arc<AppState>>) -> axum::Json<serde_json::Value> {
    axum::Json(json!({
        "metrics": st.metrics.snapshot(),
        "bans": st.bans.snapshot(),
        "anomaly": {
            "enabled": st.anomaly.config().enabled,
            "windowSecs": st.anomaly.config().window_secs,
            "notFoundThreshold": st.anomaly.config().not_found_threshold,
            "wafBlockThreshold": st.anomaly.config().waf_block_threshold,
            "rateThreshold": st.anomaly.config().rate_threshold,
            "banSecs": st.anomaly.config().ban_secs,
            "tracked": st.anomaly.tracked_entries(),
        },
        "sites": st.sites.load().len(),
        "rules": st.rules.load().len(),
        "wafRules": st.waf.load().len(),
        "conns": st.limiter.active_total(),
        "tls": {
            "listen": st.cfg.engine.https_listen,
            "certs": st.certs.load().summary(),
        },
    }))
}

fn hop_by_hop(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "proxy-connection"
    )
}

fn text_response(status: StatusCode, msg: &str) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .body(Body::from(msg.to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn trigger_auto_ban(st: &Arc<AppState>, ban: AutoBan) {
    st.metrics.auto_banned.inc();
    tracing::info!("自动封禁 {}（{}）：{}", ban.ip, ban.source, ban.reason);
    let st2 = st.clone();
    tokio::spawn(async move {
        let ttl = st2.anomaly.config().ban_secs;
        let res = st2
            .rpc
            .call_ok(
                "ban.add",
                json!({
                    "target": ban.ip.to_string(),
                    "reason": ban.reason,
                    "source": ban.source,
                    "ttl_secs": ttl,
                    "method": "drop",
                    "created_by": "engine",
                    "kernel": st2.cfg.ban.kernel_enabled,
                }),
            )
            .await;
        if let Err(e) = res {
            tracing::warn!("自动封禁落库失败 {}：{e}", ban.ip);
        }
    });
}

/// 请求级上下文：明细日志需要，但分钟聚合不需要，所以单独传一份轻量结构。
#[derive(Clone)]
struct LogCtx {
    ip: IpAddr,
    method: String,
    host: String,
    path: String,
    query: String,
    ua: String,
}

fn trunc(s: &str, n: usize) -> &str {
    if s.chars().count() <= n {
        s
    } else {
        s.char_indices().nth(n).map(|(i, _)| &s[..i]).unwrap_or(s)
    }
}

async fn proxy_handler(State(st): State<Arc<AppState>>, req: Request<Body>) -> Response {
    let started = Instant::now();
    let (parts, body) = req.into_parts();
    let peer_ip = parts
        .extensions
        .get::<ClientIp>()
        .map(|c| c.0)
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let method = parts.method.clone();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().unwrap_or("").to_string();
    let host_hdr = parts
        .headers
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let ua = parts
        .headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let log = LogCtx {
        ip: peer_ip,
        method: method.to_string(),
        host: host_hdr.clone(),
        path: path.clone(),
        query: query.clone(),
        ua: ua.clone(),
    };
    let req_bytes: u64 = parts
        .headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    st.metrics.requests.inc();
    st.metrics.bytes_in.add(req_bytes);

    // 1) 限速/异常检测（按请求计数，阈值触发即封禁并当场拒绝）
    if let Some(ban) = st.anomaly.record(peer_ip, EventKind::Request) {
        st.metrics.rate_limited.inc();
        trigger_auto_ban(&st, ban);
        let resp = text_response(StatusCode::TOO_MANY_REQUESTS, "请求过于频繁，已临时封禁");
        record_finish(&st, &log, "", 429, req_bytes, 0, true, started);
        return resp;
    }

    // 2) 站点匹配
    let site = st.sites.load().match_host(&host_hdr).cloned();
    let site_id = site.as_ref().map(|s| s.id.clone()).unwrap_or_default();

    // 3) 规则（block / redirect / mock / proxy 改写）
    let rule = st.rules.load().find(&site_id, method.as_str(), &path).cloned();
    let mut upstream_override: Option<String> = None;
    if let Some(r) = &rule {
        match r.action.as_str() {
            "block" => {
                st.metrics.blocked_rule.inc();
                let resp = text_response(StatusCode::FORBIDDEN, "请求被规则拦截");
                record_finish(&st, &log, &site_id, 403, req_bytes, 0, true, started);
                return resp;
            }
            "redirect" => {
                let status = if (300..400).contains(&r.status) { r.status } else { 302 };
                let location = if r.target.is_empty() { "/" } else { r.target.as_str() };
                let resp = Response::builder()
                    .status(StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND))
                    .header("location", location)
                    .body(Body::empty())
                    .unwrap_or_else(|_| Response::new(Body::empty()));
                record_finish(&st, &log, &site_id, status, req_bytes, 0, false, started);
                return resp;
            }
            "mock" => {
                let status = if (200..600).contains(&r.status) { r.status } else { 200 };
                let resp = Response::builder()
                    .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
                    .header("content-type", "application/json; charset=utf-8")
                    .body(Body::from(r.target.clone()))
                    .unwrap_or_else(|_| Response::new(Body::empty()));
                record_finish(&st, &log, &site_id, status, req_bytes, r.target.len() as u64, false, started);
                return resp;
            }
            "proxy" if r.target.starts_with("http") => {
                upstream_override = Some(r.target.clone());
            }
            _ => {}
        }
    }

    // 4) WAF
    if let Some(hit) = st.waf.load().check(peer_ip, &path, &query, &ua) {
        if hit.action == "block" {
            st.metrics.blocked_waf.inc();
            if let Some(ban) = st.anomaly.record(peer_ip, EventKind::WafBlocked) {
                trigger_auto_ban(&st, ban);
            }
            let resp = text_response(StatusCode::FORBIDDEN, "请求被 WAF 拦截");
            record_finish(&st, &log, &site_id, 403, req_bytes, 0, true, started);
            return resp;
        }
    }

    // 5) 上游目标
    let (scheme, host, port, base_path) = if let Some(u) = &upstream_override {
        match parse_upstream(u) {
            Some(v) => v,
            None => {
                let resp = text_response(StatusCode::BAD_GATEWAY, "规则里的上游地址非法");
                record_finish(&st, &log, &site_id, 502, req_bytes, 0, false, started);
                return resp;
            }
        }
    } else if let Some(s) = &site {
        (
            s.target_scheme.clone(),
            s.target_host.clone(),
            s.target_port,
            s.target_path.clone(),
        )
    } else if !st.cfg.engine.default_upstream.is_empty() {
        match parse_upstream(&st.cfg.engine.default_upstream) {
            Some(v) => v,
            None => {
                let resp = text_response(StatusCode::NOT_FOUND, "未匹配站点");
                record_finish(&st, &log, "", 404, req_bytes, 0, false, started);
                return resp;
            }
        }
    } else {
        let resp = text_response(StatusCode::NOT_FOUND, "未匹配站点");
        record_finish(&st, &log, "", 404, req_bytes, 0, false, started);
        return resp;
    };

    let base = base_path.trim_end_matches('/');
    let full_path = if base.is_empty() { path.clone() } else { format!("{base}{path}") };
    let query_part = if query.is_empty() { String::new() } else { format!("?{query}") };
    let url = format!("{scheme}://{host}:{port}{full_path}{query_part}");
    let Ok(uri) = url.parse::<hyper::Uri>() else {
        let resp = text_response(StatusCode::BAD_GATEWAY, "上游地址非法");
        record_finish(&st, &log, &site_id, 502, req_bytes, 0, false, started);
        return resp;
    };

    // 6) 组装上游请求头
    let mut headers = HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if hop_by_hop(name.as_str()) {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    let preserve_host = site.as_ref().map(|s| s.preserve_host).unwrap_or(false);
    let authority = if (scheme == "https" && port == 443) || (scheme == "http" && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    if !preserve_host || !headers.contains_key(HOST) {
        if let Ok(v) = HeaderValue::from_str(&authority) {
            headers.insert(HOST, v);
        }
    }
    // X-Forwarded-For 追加
    let xff = match headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        Some(prev) if !prev.is_empty() => format!("{prev}, {}", peer_ip),
        _ => peer_ip.to_string(),
    };
    if let Ok(v) = HeaderValue::from_str(&xff) {
        headers.insert(HeaderName::from_static("x-forwarded-for"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&peer_ip.to_string()) {
        headers.insert(HeaderName::from_static("x-real-ip"), v);
    }
    headers.insert(HeaderName::from_static("x-forwarded-proto"), HeaderValue::from_static("http"));

    let mut up_req = match Request::builder().method(method.clone()).uri(uri).body(body) {
        Ok(r) => r,
        Err(_) => {
            let resp = text_response(StatusCode::BAD_GATEWAY, "构造上游请求失败");
            record_finish(&st, &log, &site_id, 502, req_bytes, 0, false, started);
            return resp;
        }
    };
    *up_req.headers_mut() = headers;

    // 7) 回源：连接 + 首字节总预算
    let header_timeout = Duration::from_millis(st.cfg.engine.upstream_header_timeout_ms.max(100));
    let resp = match tokio::time::timeout(header_timeout, st.client.request(up_req)).await {
        Err(_) => {
            st.metrics.upstream_timeouts.inc();
            let resp = text_response(StatusCode::GATEWAY_TIMEOUT, "上游响应超时");
            record_finish(&st, &log, &site_id, 504, req_bytes, 0, false, started);
            return resp;
        }
        Ok(Err(e)) => {
            st.metrics.upstream_errors.inc();
            tracing::debug!("上游请求失败 {}：{e}", url);
            let resp = text_response(StatusCode::BAD_GATEWAY, "上游不可达");
            record_finish(&st, &log, &site_id, 502, req_bytes, 0, false, started);
            return resp;
        }
        Ok(Ok(r)) => r,
    };

    let status = resp.status();
    let (rparts, rbody) = resp.into_parts();
    let mut out_headers = HeaderMap::new();
    for (name, value) in rparts.headers.iter() {
        if hop_by_hop(name.as_str()) {
            continue;
        }
        out_headers.append(name.clone(), value.clone());
    }
    let resp_bytes: u64 = rparts
        .headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    // 8) 响应体流式回传 + 空闲超时
    let idle = Duration::from_millis(st.cfg.engine.upstream_idle_timeout_ms.max(100));
    let body_stream = rbody.into_data_stream();
    let metrics_out = st.metrics.clone();
    let stream = futures_util::stream::unfold((body_stream, idle), move |(mut s, idle)| {
        let metrics_out = metrics_out.clone();
        async move {
            match tokio::time::timeout(idle, s.next()).await {
                Ok(Some(Ok(chunk))) => {
                    metrics_out.bytes_out.add(chunk.len() as u64);
                    Some((Ok::<Bytes, std::io::Error>(chunk), (s, idle)))
                }
                Ok(Some(Err(e))) => Some((Err(std::io::Error::other(e.to_string())), (s, idle))),
                Ok(None) => None,
                Err(_) => Some((
                    Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream idle timeout")),
                    (s, idle),
                )),
            }
        }
    });
    let out_body = Body::from_stream(stream);

    let mut response = Response::builder()
        .status(status)
        .body(out_body)
        .unwrap_or_else(|_| Response::new(Body::empty()));
    *response.headers_mut() = out_headers;

    // 9) 404 爆发检测（响应状态已知即可判定，不必等响应体传完）
    if status == StatusCode::NOT_FOUND {
        if let Some(ban) = st.anomaly.record(peer_ip, EventKind::NotFound) {
            trigger_auto_ban(&st, ban);
        }
    }

    record_finish(&st, &log, &site_id, status.as_u16(), req_bytes, resp_bytes, false, started);
    response
}

/// 把响应状态/耗时记进指标与流量聚合
fn record_finish(
    st: &Arc<AppState>,
    ctx: &LogCtx,
    site_id: &str,
    status: u16,
    req_bytes: u64,
    resp_bytes: u64,
    blocked: bool,
    started: Instant,
) {
    let ms = started.elapsed().as_millis() as u64;
    st.metrics.latency.observe(ms);
    st.metrics.bytes_out.add(resp_bytes);
    match status / 100 {
        2 => st.metrics.status_2xx.inc(),
        3 => st.metrics.status_3xx.inc(),
        4 => st.metrics.status_4xx.inc(),
        5 => st.metrics.status_5xx.inc(),
        _ => {}
    }
    st.traffic.record(site_id, status, req_bytes, resp_bytes, blocked);
    st.traffic_log.record(json!({
        "ts": now_secs(),
        "ip": ctx.ip.to_string(),
        "method": ctx.method,
        "host": trunc(&ctx.host, 255),
        "path": trunc(&ctx.path, 1024),
        "query": trunc(&ctx.query, 1024),
        "status": status,
        "bytesIn": req_bytes,
        "bytesOut": resp_bytes,
        "durationMs": ms,
        "siteId": site_id,
        "blocked": if blocked { 1 } else { 0 },
        "ua": trunc(&ctx.ua, 512),
    }));
}

fn parse_upstream(url: &str) -> Option<(String, String, u16, String)> {
    let rest = url.strip_prefix("https://").map(|r| ("https", r)).or_else(|| url.strip_prefix("http://").map(|r| ("http", r)))?;
    let (scheme, rest) = rest;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => {
            (h.to_string(), p.parse::<u16>().ok()?)
        }
        _ => (authority.to_string(), if scheme == "https" { 443 } else { 80 }),
    };
    if host.is_empty() {
        return None;
    }
    Some((scheme.to_string(), host, port, path.to_string()))
}

/// 数据面 accept 循环：封禁闸门 + 并发限制 + 每连接一个 tokio 任务
/// 明文 HTTP 数据面 accept 循环。
pub async fn serve_proxy(listener: TcpListener, state: Arc<AppState>) {
    serve_loop(listener, state, None).await;
}

/// HTTPS 数据面 accept 循环：封禁闸门与并发限制在 TLS 握手**之前**执行，
/// 被封禁的源连握手都拿不到，避免恶意 TLS 握手消耗 CPU。
pub async fn serve_tls_proxy(listener: TcpListener, state: Arc<AppState>, tls: Arc<rustls::ServerConfig>) {
    serve_loop(listener, state, Some(tokio_rustls::TlsAcceptor::from(tls))).await;
}

async fn serve_loop(listener: TcpListener, state: Arc<AppState>, acceptor: Option<tokio_rustls::TlsAcceptor>) {
    let router = build_router(state.clone());
    loop {
        let (stream, peer): (tokio::net::TcpStream, SocketAddr) = match listener.accept().await {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("accept 失败：{e}");
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            }
        };

        // 1) 封禁闸门：内存表命中即丢，不进入 TLS/HTTP 解析
        if let Verdict::Banned(entry) = state.bans.check(peer.ip()) {
            state.metrics.conn_dropped_banned.inc();
            state.bans.drops.fetch_add(1, Ordering::Relaxed);
            if entry.method == "status403" {
                tokio::spawn(async move {
                    let mut s = stream;
                    let _ = s
                        .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    let _ = s.shutdown().await;
                });
            } else {
                // 直接关闭：不回复任何字节，扫描器拿不到指纹，也省一次写
                drop(stream);
            }
            continue;
        }

        // 2) 并发上限：全局 + 单 IP
        let Some(guard) = state.limiter.try_acquire(peer.ip()) else {
            state.metrics.conn_rejected_limit.inc();
            let _ = stream.set_linger(Some(Duration::ZERO));
            drop(stream);
            continue;
        };
        state.metrics.conn_accepted.inc();

        // （连接任务只需要 state 的 Arc，由 router 持有）
        let app = router.clone();
        let st = state.clone();
        let acceptor = acceptor.clone();
        tokio::spawn(async move {
            let _guard = guard;
            match acceptor {
                Some(acceptor) => {
                    let budget = Duration::from_millis(st.cfg.engine.tls_handshake_timeout_ms.max(500));
                    match tokio::time::timeout(budget, acceptor.accept(stream)).await {
                        Ok(Ok(tls_stream)) => {
                            st.metrics.tls_handshakes.inc();
                            serve_http(tls_stream, peer, app).await;
                        }
                        Ok(Err(e)) => {
                            st.metrics.tls_handshake_failed.inc();
                            tracing::debug!("TLS 握手失败 {}：{e}", peer.ip());
                        }
                        Err(_) => {
                            st.metrics.tls_handshake_failed.inc();
                            tracing::debug!("TLS 握手超时 {}", peer.ip());
                        }
                    }
                }
                None => serve_http(stream, peer, app).await,
            }
        });
    }
}

async fn serve_http<I>(stream: I, peer: SocketAddr, app: Router)
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);
    let svc = service_fn(move |mut req: Request<Incoming>| {
        req.extensions_mut().insert(ClientIp(peer.ip()));
        let mut app = app.clone();
        async move { app.call(req.map(Body::new)).await }
    });
    let mut builder = http1::Builder::new();
    builder.timer(TokioTimer::new());
    builder.header_read_timeout(Duration::from_secs(10));
    let conn = builder.serve_connection(io, svc);
    if let Err(e) = conn.await {
        tracing::trace!("连接结束：{e}");
    }
}

#[allow(dead_code)]
fn _assert_http_client(_: &HttpClient) {}
#[allow(dead_code)]
fn _assert_method(_: &Method) {}
#[allow(dead_code)]
fn _assert_waf(_: &WafEngine) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_upstream_variants() {
        assert_eq!(
            parse_upstream("https://example.com").unwrap(),
            ("https".to_string(), "example.com".to_string(), 443, "".to_string())
        );
        assert_eq!(
            parse_upstream("http://127.0.0.1:8080/base").unwrap(),
            ("http".to_string(), "127.0.0.1".to_string(), 8080, "/base".to_string())
        );
        assert!(parse_upstream("ftp://x").is_none());
        assert!(parse_upstream("http:///nohost").is_none());
    }
}
