//! TLS 终止端到端测试：真实 TCP + TLS 握手 + HTTP/1.1 代理到上游。
//!
//! 用假 RPC 服务（Unix socket 上应答 site.list / cert.list 等）构造引擎状态，
//! 这样不需要起 rp-sqlite 进程，也能验证「配置 → 证书表 → 握手 → 代理」整条链路。

use arc_swap::ArcSwap;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::config::Config;
use rp_core::rpc::RpcClient;
use rp_core::tls::{generate_self_signed, CertRecord, CertStore};
use rp_engine::anomaly::AnomalyDetector;
use rp_engine::bans::BanState;
use rp_engine::cache::{CacheRuleTable, ResponseCache};
use rp_engine::metrics::Metrics;
use rp_engine::proxy::serve_tls_proxy;
use rp_engine::state::{AppState, ConnLimiter, HotCertResolver, RuleTable, SiteTable, TrafficCollector, TrafficLogCollector};
use rp_engine::waf::WafEngine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixListener};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn init_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn temp_sock(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("rp-tls-test-{}-{}-{}.sock", std::process::id(), tag, n))
}

/// 假 RPC 服务：按方法名返回固定 JSON；`routes` 里没有的方法一律返回 `{}`。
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

/// 上游：任何请求都回 200 + "hello-from-upstream"
async fn spawn_upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 19\r\nconnection: close\r\n\r\nhello-from-upstream")
                    .await;
                let _ = stream.shutdown().await;
            });
        }
    });
    addr
}

fn base_config() -> Config {
    let mut cfg = Config::default();
    cfg.kernel.enabled = false;
    cfg.ban.kernel_enabled = false;
    cfg.ban.whitelist = vec![];
    cfg.engine.tls_handshake_timeout_ms = 3000;
    cfg
}

fn build_state(cfg: &Config, rpc: RpcClient) -> Arc<AppState> {
    init_crypto();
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

fn cert_record(domain: &str, alts: &[&str]) -> (Value, CertRecord) {
    let alt: Vec<String> = alts.iter().map(|s| s.to_string()).collect();
    let g = generate_self_signed(domain, &alt, 30).unwrap();
    let rec = CertRecord {
        id: format!("cert-{domain}"),
        domain: domain.into(),
        alt_names: alt,
        cert_pem: g.cert_pem,
        key_pem: g.key_pem,
        source: "self_signed".into(),
        expires_at: Some(g.expires_at),
    };
    let row = json!({
        "id": rec.id,
        "domain": rec.domain,
        "altNames": rec.alt_names,
        "certPem": rec.cert_pem,
        "keyPem": rec.key_pem,
        "source": rec.source,
        "expiresAt": rec.expires_at,
        "createdAt": 1,
        "updatedAt": 1,
    });
    (row, rec)
}

async fn start_tls_proxy(state: Arc<AppState>) -> SocketAddr {
    init_crypto();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let tls = rp_core::tls::server_config(Arc::new(HotCertResolver::new(state.clone()))).unwrap();
    let st = state.clone();
    tokio::spawn(async move { serve_tls_proxy(listener, st, tls).await });
    addr
}

#[derive(Debug)]
struct AcceptAny;

impl ServerCertVerifier for AcceptAny {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &rustls::crypto::ring::default_provider().signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &rustls::crypto::ring::default_provider().signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
    }
}

fn tls_connector() -> tokio_rustls::TlsConnector {
    init_crypto();
    let mut cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    tokio_rustls::TlsConnector::from(Arc::new(cfg))
}

async fn https_get(addr: SocketAddr, sni: &str, host: &str) -> Result<String, String> {
    let stream = TcpStream::connect(addr).await.map_err(|e| format!("connect: {e}"))?;
    let name = ServerName::try_from(sni.to_string()).map_err(|e| format!("sni: {e}"))?;
    let mut tls = tls_connector().connect(name, stream).await.map_err(|e| format!("tls: {e}"))?;
    let req = format!("GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    tls.write_all(req.as_bytes()).await.map_err(|e| format!("write: {e}"))?;
    let mut out = Vec::new();
    tls.read_to_end(&mut out).await.map_err(|e| format!("read: {e}"))?;
    Ok(String::from_utf8_lossy(&out).to_string())
}

#[tokio::test]
async fn tls_handshake_and_proxy_roundtrip() {
    let upstream = spawn_upstream().await;
    let (row, _) = cert_record("a.test", &["www.a.test"]);
    let routes = json!({
        "site.list": {"items": [{
            "id": "s1", "name": "tls-site", "enabled": true, "serverNames": "a.test",
            "targetScheme": "http", "targetHost": "127.0.0.1", "targetPort": upstream.port()
        }]},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "ban.list": {"items": []},
        "whitelist.list": {"items": []},
        "cert.list": {"items": [row]},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let cfg = base_config();
    let state = build_state(&cfg, rpc);
    state.reload_config().await;
    assert_eq!(state.certs.load().len(), 1, "证书应从 sqlite 热加载进引擎");
    assert_eq!(state.sites.load().len(), 1);

    let addr = start_tls_proxy(state.clone()).await;
    let resp = https_get(addr, "a.test", "a.test").await.unwrap();
    assert!(resp.starts_with("HTTP/1.1 200"), "响应异常：{resp}");
    assert!(resp.contains("hello-from-upstream"), "响应体异常：{resp}");
    assert_eq!(state.metrics.tls_handshakes.get(), 1);
    assert_eq!(state.metrics.tls_handshake_failed.get(), 0);
}

#[tokio::test]
async fn unknown_sni_is_rejected_when_multiple_certs() {
    let (r1, _) = cert_record("a.test", &[]);
    let (r2, _) = cert_record("b.test", &[]);
    let routes = json!({
        "site.list": {"items": []},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "ban.list": {"items": []},
        "whitelist.list": {"items": []},
        "cert.list": {"items": [r1, r2]},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let state = build_state(&base_config(), rpc);
    state.reload_config().await;
    let addr = start_tls_proxy(state.clone()).await;

    // 两张证书且没有兜底 → 未知 SNI 握手失败
    let err = https_get(addr, "c.test", "c.test").await.unwrap_err();
    assert!(err.starts_with("tls:"), "应握手失败，实际：{err}");
    assert_eq!(state.metrics.tls_handshake_failed.get(), 1);

    // 已知 SNI 仍可用（无站点会 404，但握手成功）
    let resp = https_get(addr, "a.test", "a.test").await.unwrap();
    assert!(resp.starts_with("HTTP/1.1"), "握手成功应返回 HTTP 响应：{resp}");
    assert_eq!(state.metrics.tls_handshakes.get(), 1);
}

/// 取本机一个非环回地址：引擎的封禁判定对 127.0.0.0/8 永远放行（防止锁死本机管理入口），
/// 所以验证「封禁在握手前生效」必须用非环回地址。
fn local_non_loopback_ip() -> Option<std::net::IpAddr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("10.255.255.255:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        None
    } else {
        Some(ip)
    }
}

#[tokio::test]
async fn banned_ip_is_dropped_before_tls_handshake() {
    let Some(ip) = local_non_loopback_ip() else {
        eprintln!("跳过：本机没有可用的非环回地址");
        return;
    };
    let (row, _) = cert_record("a.test", &[]);
    let routes = json!({
        "site.list": {"items": []},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "whitelist.list": {"items": []},
        "cert.list": {"items": [row]},
        "ban.list": {"items": [{
            "id": "b1", "target": ip.to_string(), "reason": "test", "source": "manual",
            "method": "drop", "createdAt": 1, "expiresAt": null, "kernel": false
        }]},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let state = build_state(&base_config(), rpc);
    state.reload_config().await;
    state.bans.reload(&state.rpc).await.unwrap();
    assert!(matches!(state.bans.check(ip), rp_engine::bans::Verdict::Banned(_)));

    init_crypto();
    let listener = TcpListener::bind("0.0.0.0:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let tls = rp_core::tls::server_config(Arc::new(HotCertResolver::new(state.clone()))).unwrap();
    let st = state.clone();
    tokio::spawn(async move { serve_tls_proxy(listener, st, tls).await });
    let addr = SocketAddr::new(ip, port);

    let err = https_get(addr, "a.test", "a.test").await.unwrap_err();
    // 服务端在 accept 后立刻 drop，客户端可能停在握手（tls:）或首次读/写（read:/write:）
    // 阶段报对端关闭；无论哪种，只要没拿到 HTTP 响应且握手/失败计数为 0 就说明闸门生效。
    assert!(
        err.starts_with("tls:") || err.starts_with("read:") || err.starts_with("write:") || err.starts_with("connect:"),
        "封禁源不应完成握手：{err}"
    );
    assert_eq!(state.metrics.conn_dropped_banned.get(), 1);
    assert_eq!(state.metrics.tls_handshakes.get(), 0, "封禁源在握手前就被丢弃");
    assert_eq!(state.metrics.tls_handshake_failed.get(), 0, "不算握手失败");
}

#[tokio::test]
async fn cert_reload_is_hot() {
    let upstream = spawn_upstream().await;
    let (row, _) = cert_record("hot.test", &[]);
    let routes = json!({
        "site.list": {"items": [{
            "id": "s1", "name": "hot", "enabled": true, "serverNames": "hot.test",
            "targetScheme": "http", "targetHost": "127.0.0.1", "targetPort": upstream.port()
        }]},
        "rule.list": {"items": []},
        "waf.list": {"items": []},
        "ban.list": {"items": []},
        "whitelist.list": {"items": []},
        "cert.list": {"items": []},
    });
    let (_sock, rpc) = fake_rpc(routes).await;
    let state = build_state(&base_config(), rpc);
    state.reload_config().await;
    let addr = start_tls_proxy(state.clone()).await;

    // 启动时没有证书 → 握手失败
    let err = https_get(addr, "hot.test", "hot.test").await.unwrap_err();
    assert!(err.starts_with("tls:"), "{err}");

    // 模拟面板上传后重新拉配置（引擎收到 config.changed 会调用同一函数）
    let (row2, _) = cert_record("hot.test", &[]);
    assert_eq!(row2["domain"], row["domain"]);
    let records: Vec<CertRecord> = vec![serde_json::from_value(row).unwrap()];
    let (store, warn) = CertStore::build(&records, rp_core::time::now_secs());
    assert!(warn.is_empty());
    state.certs.store(Arc::new(store));

    // 不重启监听，直接再握手即可成功
    let resp = https_get(addr, "hot.test", "hot.test").await.unwrap();
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    assert!(resp.contains("hello-from-upstream"));
}
