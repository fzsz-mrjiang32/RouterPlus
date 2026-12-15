//! 控制台反向代理端到端测试：引擎按 `/_console` 前缀把请求分流到面板 / 静态服务。
//!
//! 用两个假上游（panel / static）记录收到的路径、方法、查询串、请求体与 Cookie，
//! 验证：前缀剥离、API 路径归面板、资源/SPA 路径归静态、Cookie/Set-Cookie 透传、
//! 302 补斜杠、健康检查，以及控制台流量不进入站点规则/WAF/统计。

use arc_swap::ArcSwap;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::config::Config;
use rp_core::rpc::RpcClient;
use rp_engine::anomaly::AnomalyDetector;
use rp_engine::bans::BanState;
use rp_engine::cache::{CacheRuleTable, ResponseCache};
use rp_engine::metrics::Metrics;
use rp_engine::proxy::serve_proxy;
use rp_engine::state::{AppState, ConnLimiter, RuleTable, SiteTable, TrafficCollector, TrafficLogCollector};
use rp_engine::waf::WafEngine;
use rp_core::tls::CertStore;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixListener};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_sock(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("rp-console-test-{}-{}-{}.sock", std::process::id(), tag, n))
}

async fn fake_rpc() -> RpcClient {
    let sock = temp_sock("rpc");
    let _ = std::fs::remove_file(&sock);
    let listener = UnixListener::bind(&sock).unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let (rd, mut wr) = stream.into_split();
                let mut lines = BufReader::new(rd).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
                    let id = req.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    if method == "subscribe" {
                        continue;
                    }
                    let resp = json!({"id": id, "ok": true, "result": {}});
                    if wr.write_all(format!("{resp}\n").as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    RpcClient::connect(&sock).await.unwrap()
}

/// 假上游：解析请求并把「上游名 + 方法 + 路径?查询 + Cookie + 请求体」回显在响应体里。
/// 面板上游额外下发 Set-Cookie，用于验证响应头透传。
async fn spawn_mock(name: &'static str, set_cookie: bool) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 1024];
                let head_end = loop {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.lines();
                let req_line = lines.next().unwrap_or("").to_string();
                let mut content_length = 0usize;
                let mut cookie = String::new();
                for line in lines {
                    let lower = line.to_ascii_lowercase();
                    if let Some(v) = lower.strip_prefix("content-length:") {
                        content_length = v.trim().parse().unwrap_or(0);
                    }
                    if let Some(v) = lower.strip_prefix("cookie:") {
                        cookie = v.trim().to_string();
                    }
                }
                while buf.len() < head_end + content_length {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = String::from_utf8_lossy(&buf[head_end..head_end + content_length]).to_string();
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                let payload = format!("{name}|{method}|{path}|{cookie}|{body}");
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n",
                    payload.len()
                );
                if set_cookie {
                    resp.push_str("set-cookie: rp_token=test-cookie; Path=/; HttpOnly\r\n");
                }
                resp.push_str("\r\n");
                resp.push_str(&payload);
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    addr
}

fn build_state(cfg: &Config, rpc: RpcClient) -> Arc<AppState> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let https = HttpsConnectorBuilder::new().with_webpki_roots().https_or_http().enable_http1().build();
    let client = Client::builder(TokioExecutor::new())
        .pool_idle_timeout(Duration::from_secs(30))
        .build(https);
    Arc::new(AppState {
        cfg: cfg.clone(),
        rpc,
        bans: Arc::new(BanState::new(cfg)),
        anomaly: Arc::new(AnomalyDetector::new(cfg.anomaly.clone())),
        sites: ArcSwap::from_pointee(SiteTable::default()),
        rules: ArcSwap::from_pointee(RuleTable::default()),
        waf: ArcSwap::from_pointee(WafEngine::default()),
        cache_rules: ArcSwap::from_pointee(CacheRuleTable::default()),
        cache: Arc::new(ResponseCache::new(cfg.engine.cache_max_entries, cfg.engine.cache_max_body_bytes)),
        certs: ArcSwap::from_pointee(CertStore::default()),
        metrics: Arc::new(Metrics::default()),
        traffic: TrafficCollector::default(),
        traffic_log: TrafficLogCollector::new(cfg.engine.traffic_log_sample_rate, cfg.engine.traffic_log_max_per_flush.max(64) * 4),
        limiter: Arc::new(ConnLimiter::new(cfg.engine.max_connections_per_ip, cfg.engine.max_connections, cfg.anomaly.max_tracked_ips)),
        client,
        started_at: 0,
    })
}

async fn http_req(addr: SocketAddr, raw: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(raw.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    String::from_utf8_lossy(&out).to_string()
}

async fn start_engine(state: Arc<AppState>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let st = state.clone();
    tokio::spawn(async move { serve_proxy(listener, st).await });
    addr
}

#[tokio::test]
async fn console_requests_are_proxied_to_panel_and_static() {
    let panel = spawn_mock("panel", true).await;
    let static_srv = spawn_mock("static", false).await;
    let rpc = fake_rpc().await;
    let mut cfg = Config::default();
    cfg.kernel.enabled = false;
    cfg.ban.kernel_enabled = false;
    cfg.panel.listen = panel.to_string();
    cfg.static_service.listen = static_srv.to_string();
    cfg.panel.console_path = "/_console".into();
    let state = build_state(&cfg, rpc);
    let addr = start_engine(state.clone()).await;

    // 1) 控制台根：缺斜杠 → 302 到 /_console/
    let resp = http_req(addr, "GET /_console HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.starts_with("HTTP/1.1 302"), "应 302 补斜杠：{resp}");
    assert!(resp.to_ascii_lowercase().contains("location: /_console/"), "Location 异常：{resp}");

    // 2) 静态资源与 SPA 路由 → 静态服务（剥离前缀）
    let resp = http_req(addr, "GET /_console/assets/app.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.contains("static|GET|/assets/app.js|"), "资源应由静态服务处理：{resp}");
    let resp = http_req(addr, "GET /_console/login HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.contains("static|GET|/login|"), "SPA 路由应回退到静态服务：{resp}");

    // 3) 登录 API → 面板：路径剥离、查询串保留、Cookie 与请求体透传、Set-Cookie 回传
    let raw = "POST /_console/auth/login?next=%2F HTTP/1.1\r\nHost: x\r\nCookie: rp_token=abc\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{\"password\":\"p\"}";
    let resp = http_req(addr, raw).await;
    assert!(
        resp.contains("panel|POST|/auth/login?next=%2F|rp_token=abc|{\"password\":\"p\"}"),
        "登录请求应转发到面板：{resp}"
    );
    assert!(resp.to_ascii_lowercase().contains("set-cookie: rp_token=test-cookie"), "Set-Cookie 应透传：{resp}");

    // 4) GraphQL / 健康检查 → 面板
    let resp = http_req(addr, "POST /_console/graphql HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
    assert!(resp.contains("panel|POST|/graphql|"), "GraphQL 应由面板处理：{resp}");
    let resp = http_req(addr, "GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.contains("panel|GET|/health|"), "/health 应由面板处理：{resp}");
    let resp = http_req(addr, "GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.contains("panel|GET|/api/health|"), "/api/health 应由面板处理：{resp}");

    // 5) 控制台请求不进入站点规则/WAF/流量统计
    assert_eq!(state.metrics.requests.get(), 0, "控制台请求不应计入代理请求指标");
    assert!(state.traffic.drain().is_empty(), "控制台请求不应进入站点流量聚合");

    // 6) 非控制台路径且无站点 → 仍然 404（没有把根路径误当控制台）
    let resp = http_req(addr, "GET /unknown HTTP/1.1\r\nHost: nosite.local\r\nConnection: close\r\n\r\n").await;
    assert!(resp.starts_with("HTTP/1.1 404"), "未知站点应 404：{resp}");
}

#[tokio::test]
async fn console_panel_down_returns_502() {
    // 拿一个已关闭的端口作为面板上游
    let dead = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap()
    };
    let static_srv = spawn_mock("static", false).await;
    let rpc = fake_rpc().await;
    let mut cfg = Config::default();
    cfg.kernel.enabled = false;
    cfg.ban.kernel_enabled = false;
    cfg.panel.listen = dead.to_string();
    cfg.static_service.listen = static_srv.to_string();
    let state = build_state(&cfg, rpc);
    let addr = start_engine(state).await;
    let resp = http_req(addr, "GET /_console/graphql HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(resp.starts_with("HTTP/1.1 502"), "面板不可达应返回 502：{resp}");
}
