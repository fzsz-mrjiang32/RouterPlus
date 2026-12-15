//! CDN 响应缓存端到端测试：真实 TCP 代理 + 假上游 + 假 RPC。
//!
//! 覆盖：站点级缓存命中/未命中、凭证与 no-store 绕过、POST 不缓存、Set-Cookie 不缓存、
//! 规则化键（allowlist / accept-language Vary）、stale-while-revalidate 只回一次、
//! 严格 Vary 不缓存、引擎管理面统计/条目/清除。

use arc_swap::ArcSwap;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::config::Config;
use rp_core::rpc::RpcClient;
use rp_core::tls::CertStore;
use rp_engine::anomaly::AnomalyDetector;
use rp_engine::bans::BanState;
use rp_engine::cache::{CacheRuleTable, ResponseCache};
use rp_engine::metrics::Metrics;
use rp_engine::proxy::{build_admin_router, serve_proxy};
use rp_engine::state::{AppState, ConnLimiter, RuleTable, SiteTable, TrafficCollector, TrafficLogCollector};
use rp_engine::waf::WafEngine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixListener};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_sock(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("rp-cache-test-{}-{}-{}.sock", std::process::id(), tag, n))
}

async fn fake_rpc(routes: Value) -> (PathBuf, RpcClient) {
    let sock = temp_sock("rpc");
    let _ = std::fs::remove_file(&sock);
    let listener = UnixListener::bind(&sock).unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let routes = routes.clone();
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
                    let result = routes.get(method).cloned().unwrap_or_else(|| json!({}));
                    let resp = json!({"id": id, "ok": true, "result": result});
                    if wr.write_all(format!("{resp}\n").as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    let client = RpcClient::connect(&sock).await.unwrap();
    (sock, client)
}

struct Upstream {
    addr: SocketAddr,
    hits: Arc<AtomicUsize>,
}

/// 假上游：按路径返回不同响应，计数器记录真实回源次数。
async fn spawn_upstream() -> Upstream {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits2 = hits.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let hits = hits2.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let n = match stream.read(&mut buf).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => n,
                };
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut lines = req.lines();
                let first = lines.next().unwrap_or("");
                let path = first.split_whitespace().nth(1).unwrap_or("/");
                let mut req_headers: HashMap<String, String> = HashMap::new();
                for l in lines {
                    if l.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = l.split_once(':') {
                        req_headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
                let (extra, body): (&str, String) = if path.starts_with("/set-cookie") {
                    ("set-cookie: a=1\r\n", format!("cookie-{n}"))
                } else if path.starts_with("/vary") || path.starts_with("/lang") {
                    let lang = req_headers.get("accept-language").cloned().unwrap_or_default();
                    ("vary: accept-language\r\n", format!("lang={lang}#{n}"))
                } else {
                    ("", format!("body-{n}"))
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\n{extra}connection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    Upstream { addr, hits }
}

fn base_config() -> Config {
    let mut cfg = Config::default();
    cfg.kernel.enabled = false;
    cfg.ban.kernel_enabled = false;
    cfg.ban.whitelist = vec![];
    cfg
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
        cache: Arc::new(ResponseCache::new(
            cfg.engine.cache_max_entries,
            cfg.engine.cache_max_body_bytes,
        )),
        certs: ArcSwap::from_pointee(CertStore::default()),
        metrics: Arc::new(Metrics::default()),
        traffic: TrafficCollector::default(),
        traffic_log: TrafficLogCollector::new(cfg.engine.traffic_log_sample_rate, cfg.engine.traffic_log_max_per_flush.max(64) * 4),
        limiter: Arc::new(ConnLimiter::new(
            cfg.engine.max_connections_per_ip,
            cfg.engine.max_connections,
            cfg.anomaly.max_tracked_ips,
        )),
        client,
        started_at: 0,
    })
}

async fn start_proxy(state: Arc<AppState>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let st = state.clone();
    tokio::spawn(async move { serve_proxy(listener, st).await });
    addr
}

async fn start_admin(state: Arc<AppState>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = build_admin_router(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

struct HttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
}

impl HttpResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(&name.to_ascii_lowercase()).map(|s| s.as_str())
    }
}

async fn request(
    addr: SocketAddr,
    method: &str,
    host: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
) -> HttpResponse {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
    for (k, v) in extra_headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if method != "GET" {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    let text = String::from_utf8_lossy(&out).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    HttpResponse { status, headers, body: body.to_string() }
}

fn site_row(upstream: SocketAddr, cache_enabled: bool) -> Value {
    json!({
        "id": "s1", "name": "cdn", "enabled": true, "serverNames": "cdn.test",
        "targetScheme": "http", "targetHost": "127.0.0.1", "targetPort": upstream.port(),
        "cacheEnabled": cache_enabled, "cacheTtl": 60
    })
}

#[tokio::test]
async fn cache_hit_safety_and_admin_endpoints() {
    let upstream = spawn_upstream().await;
    let routes = json!({
        "site.list": {"items": [
            site_row(upstream.addr, true),
            {
                "id": "s2", "name": "plain", "enabled": true, "serverNames": "plain.test",
                "targetScheme": "http", "targetHost": "127.0.0.1", "targetPort": upstream.addr.port(),
                "cacheEnabled": false, "cacheTtl": 60
            }
        ]},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "cacheRule.list": {"items": []},
        "whitelist.list": {"items": []},
        "ban.list": {"items": []},
        "cert.list": {"items": []},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let state = build_state(&base_config(), rpc);
    state.reload_config().await;
    let proxy = start_proxy(state.clone()).await;
    let admin = start_admin(state.clone()).await;

    // 1) 首次 MISS，第二次 HIT（不再回源）
    let r1 = request(proxy, "GET", "cdn.test", "/page", &[]).await;
    assert_eq!(r1.status, 200);
    assert_eq!(r1.body, "body-1");
    assert!(r1.header("x-cache").is_none(), "未命中不应带 x-cache");
    let r2 = request(proxy, "GET", "cdn.test", "/page", &[]).await;
    assert_eq!(r2.body, "body-1", "命中应返回缓存内容");
    assert_eq!(r2.header("x-cache"), Some("HIT"));
    assert_eq!(upstream.hits.load(Ordering::SeqCst), 1, "命中不应回源");

    // 2) 带凭证的请求既不读缓存也不写缓存
    let auth = [("Authorization", "Bearer secret")];
    let r3 = request(proxy, "GET", "cdn.test", "/page", &auth).await;
    assert_eq!(r3.body, "body-2", "带凭证必须回源，不能拿匿名缓存");
    let r4 = request(proxy, "GET", "cdn.test", "/page", &auth).await;
    assert_eq!(r4.body, "body-3", "带凭证的响应不写缓存");
    // 匿名请求仍拿到原来的匿名缓存，没被凭证响应覆盖
    let r5 = request(proxy, "GET", "cdn.test", "/page", &[]).await;
    assert_eq!(r5.body, "body-1");
    assert_eq!(r5.header("x-cache"), Some("HIT"));

    // 3) 请求 no-store 绕过缓存
    let ns = [("Cache-Control", "no-store")];
    let r6 = request(proxy, "GET", "cdn.test", "/page", &ns).await;
    assert_eq!(r6.body, "body-4");
    let r7 = request(proxy, "GET", "cdn.test", "/page", &ns).await;
    assert_eq!(r7.body, "body-5");

    // 4) 非 GET 不缓存
    let p1 = request(proxy, "POST", "cdn.test", "/page", &[]).await;
    let p2 = request(proxy, "POST", "cdn.test", "/page", &[]).await;
    assert_ne!(p1.body, p2.body, "POST 不应命中缓存");

    // 5) 响应带 Set-Cookie 不缓存
    let c1 = request(proxy, "GET", "cdn.test", "/set-cookie", &[]).await;
    let c2 = request(proxy, "GET", "cdn.test", "/set-cookie", &[]).await;
    assert_ne!(c1.body, c2.body, "Set-Cookie 响应不应缓存");

    // 6) 站点未开启缓存 → 不走缓存
    let d1 = request(proxy, "GET", "plain.test", "/page", &[]).await;
    let d2 = request(proxy, "GET", "plain.test", "/page", &[]).await;
    assert_ne!(d1.body, d2.body, "未开启缓存的站点不应缓存");

    // 7) 管理面：统计 / 条目 / 清除
    let stats = request(admin, "GET", "127.0.0.1", "/cache/stats", &[]).await;
    let stats_json: Value = serde_json::from_str(&stats.body).unwrap();
    assert_eq!(stats_json["hits"], 2, "两次匿名命中（r2、r5）");
    assert!(stats_json["misses"].as_u64().unwrap() >= 3);
    assert_eq!(stats_json["currentEntries"], 1);
    assert!(stats_json["currentBytes"].as_u64().unwrap() > 0);

    let entries = request(admin, "GET", "127.0.0.1", "/cache/entries?limit=10", &[]).await;
    let entries_json: Value = serde_json::from_str(&entries.body).unwrap();
    let items = entries_json["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert!(items[0]["key"].as_str().unwrap().starts_with("s1|GET|/page"));

    // 按 URL 清除后必须回源
    let purge_res = admin_post_json(admin, "/cache/purge", &json!({"url": "/page"})).await;
    assert_eq!(purge_res["removed"], 1);
    let after = request(proxy, "GET", "cdn.test", "/page", &[]).await;
    assert!(after.body.starts_with("body-"), "清除后应回源拿到新内容");
    assert_ne!(after.body, "body-1");
}

/// 发一个带 JSON body 的 POST（Content-Length 精确匹配）。
async fn admin_post_json(addr: SocketAddr, path: &str, body: &Value) -> Value {
    let payload = body.to_string();
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    let text = String::from_utf8_lossy(&out).to_string();
    let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    serde_json::from_str(body).unwrap_or(Value::Null)
}

#[tokio::test]
async fn cache_rule_vary_and_stale_while_revalidate() {
    let upstream = spawn_upstream().await;
    let routes = json!({
        "site.list": {"items": [site_row(upstream.addr, true)]},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "cacheRule.list": {"items": [
            {
                "id": "r1", "siteId": "s1", "pathPrefix": "/lang", "enabled": true,
                "ttlSeconds": 1, "queryMode": "all", "queryAllow": "",
                "varyMode": "accept-language", "staleSeconds": 30, "priority": 10, "createdAt": 1
            },
            {
                "id": "r2", "siteId": "s1", "pathPrefix": "/q", "enabled": true,
                "ttlSeconds": 60, "queryMode": "allowlist", "queryAllow": "page",
                "varyMode": "strict", "staleSeconds": 0, "priority": 5, "createdAt": 2
            }
        ]},
        "whitelist.list": {"items": []},
        "ban.list": {"items": []},
        "cert.list": {"items": []},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let state = build_state(&base_config(), rpc);
    state.reload_config().await;
    assert_eq!(state.cache_rules.load().len(), 2);
    let proxy = start_proxy(state.clone()).await;

    // 1) Vary: accept-language 按语言分键缓存
    let zh = [("Accept-Language", "zh-CN,zh;q=0.9")];
    let en = [("Accept-Language", "en-US,en;q=0.9")];
    let z1 = request(proxy, "GET", "cdn.test", "/lang", &zh).await;
    assert_eq!(z1.body, "lang=zh-CN,zh;q=0.9#1");
    let z2 = request(proxy, "GET", "cdn.test", "/lang", &zh).await;
    assert_eq!(z2.header("x-cache"), Some("HIT"));
    assert_eq!(z2.body, z1.body);
    // 不同语言不能串号
    let e1 = request(proxy, "GET", "cdn.test", "/lang", &en).await;
    assert_ne!(e1.body, z1.body, "不同语言应各自缓存");
    assert_eq!(e1.body, "lang=en-US,en;q=0.9#2");
    let e2 = request(proxy, "GET", "cdn.test", "/lang", &en).await;
    assert_eq!(e2.header("x-cache"), Some("HIT"));
    assert_eq!(e2.body, e1.body);

    // 2) 严格 Vary（无匹配规则）不缓存
    let v1 = request(proxy, "GET", "cdn.test", "/vary", &[("Accept-Language", "zh-CN")]).await;
    let v2 = request(proxy, "GET", "cdn.test", "/vary", &[("Accept-Language", "zh-CN")]).await;
    assert_ne!(v1.body, v2.body, "strict 模式下带 Vary 的响应不缓存");

    // 3) allowlist 查询策略：只保留 page，忽略其余参数与顺序
    let a1 = request(proxy, "GET", "cdn.test", "/q?b=2&page=1", &[]).await;
    let a2 = request(proxy, "GET", "cdn.test", "/q?page=1&x=9", &[]).await;
    assert_eq!(a2.header("x-cache"), Some("HIT"), "allowlist 下仅 page 不同顺序应命中同一键");
    assert_eq!(a2.body, a1.body);
    let a3 = request(proxy, "GET", "cdn.test", "/q?page=2", &[]).await;
    assert_ne!(a3.body, a1.body, "page 不同应分键");

    // 4) SWR：TTL=1s 过期后宽限期内回一次 STALE 并删除，下一次回源刷新
    tokio::time::sleep(Duration::from_millis(1150)).await;
    let before = upstream.hits.load(Ordering::SeqCst);
    let s1 = request(proxy, "GET", "cdn.test", "/lang", &zh).await;
    assert_eq!(s1.header("x-cache"), Some("STALE"), "过期但宽限期内应回 STALE");
    assert_eq!(s1.body, z1.body, "STALE 返回旧内容");
    assert_eq!(upstream.hits.load(Ordering::SeqCst), before, "STALE 不回源");
    let s2 = request(proxy, "GET", "cdn.test", "/lang", &zh).await;
    assert!(s2.header("x-cache").is_none(), "STALE 只回一次，下一次必须回源");
    assert_ne!(s2.body, z1.body, "回源后应刷新内容");

    let stats = state.cache.stats();
    assert_eq!(stats.stale_hits, 1, "stale 命中单独计数");
    assert!(stats.hits >= 3, "命中计数应包含 zh/en/allowlist");
}
