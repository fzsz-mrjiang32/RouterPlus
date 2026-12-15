//! 数据面引擎进程：监听代理端口，执行封禁闸门、规则、WAF、回源与异常检测。

use arc_swap::ArcSwap;
use axum::Router;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::config::Config;
use rp_core::rpc::{subscribe, RpcClient, RpcEvent};
use rp_core::time::now_secs;
use rp_engine::anomaly::AnomalyDetector;
use rp_engine::bans::BanState;
use rp_engine::cache::{CacheRuleTable, ResponseCache};
use rp_engine::metrics::Metrics;
use rp_core::tls::CertStore;
use rp_engine::proxy::{build_admin_router, serve_proxy, serve_tls_proxy};
use rp_engine::state::{AppState, ConnLimiter, HotCertResolver, RuleTable, SiteTable, TrafficCollector, TrafficLogCollector};
use rp_engine::waf::WafEngine;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let cfg = Config::load();
    let filter = format!("rp_engine={},info", cfg.log_level);
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_target(false)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(num_cpus())
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(e) = rt.block_on(run(cfg)) {
        eprintln!("[rp-engine] 启动失败：{e}");
        std::process::exit(1);
    }
}

fn num_cpus() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(2, 16)
}

async fn connect_rpc(path: &std::path::Path, attempts: u32) -> Result<RpcClient, String> {
    let mut last = String::new();
    for i in 0..attempts {
        match RpcClient::connect(path).await {
            Ok(c) => return Ok(c),
            Err(e) => {
                last = e;
                if i + 1 < attempts {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
    }
    Err(format!("连接 sqlite 服务失败：{last}"))
}

async fn run(cfg: Config) -> Result<(), String> {
    let sock = cfg.sock_path("sqlite");
    let rpc = connect_rpc(&sock, 50).await?;

    let bans = Arc::new(BanState::new(&cfg));
    bans.setup_kernel().await;
    let stats = bans.reload(&rpc).await.map_err(|e| format!("加载封禁表失败：{e}"))?;
    tracing::info!(
        "封禁表已加载：{} 段，白名单 {} 条，内核新增 {} 移除 {}（内核态={}）",
        stats.active,
        stats.whitelist,
        stats.kernel_added,
        stats.kernel_removed,
        bans.kernel_active()
    );

    let https = HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .build();
    let client = Client::builder(TokioExecutor::new())
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(32)
        .build(https);

    let state = Arc::new(AppState {
        cfg: cfg.clone(),
        rpc: rpc.clone(),
        bans: bans.clone(),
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
        started_at: now_secs(),
    });
    state.reload_config().await;
    tracing::info!(
        "配置已加载：站点 {} 个，规则 {} 条，WAF {} 条，缓存规则 {} 条",
        state.sites.load().len(),
        state.rules.load().len(),
        state.waf.load().len(),
        state.cache_rules.load().len()
    );

    // 事件订阅：封禁/配置变更 → 热重载（断线自动重连并补一次全量）
    {
        let st = state.clone();
        let sock = sock.clone();
        tokio::spawn(async move {
            loop {
                match subscribe(&sock, serde_json::json!({})).await {
                    Ok(mut rx) => {
                        tracing::info!("已订阅 sqlite 变更事件");
                        while let Some(ev) = rx.recv().await {
                            handle_event(&st, ev).await;
                        }
                        tracing::warn!("sqlite 事件订阅断开，1 秒后重连");
                    }
                    Err(e) => tracing::warn!("订阅 sqlite 事件失败：{e}"),
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                // 断线期间可能漏了变更，重连后补一次全量
                if let Err(e) = st.bans.reload(&st.rpc).await {
                    tracing::warn!("重连后重载封禁失败：{e}");
                }
                st.reload_config().await;
            }
        });
    }

    // 流量聚合定期 flush（5 秒）
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(5));
            loop {
                ticker.tick().await;
                let items = st.traffic.drain();
                if items.is_empty() {
                    continue;
                }
                if let Err(e) = st.rpc.call_ok("traffic.flush", serde_json::json!({"items": items})).await {
                    tracing::warn!("流量统计落库失败：{e}");
                }
                // 采样明细单独上报，单批量上限保护 sqlite 单 actor
                let logs = st.traffic_log.drain(st.cfg.engine.traffic_log_max_per_flush.max(1));
                if !logs.is_empty() {
                    if let Err(e) = st.rpc.call_ok("traffic.log", serde_json::json!({"items": logs})).await {
                        tracing::warn!("流量明细落库失败：{e}");
                    }
                }
                // 封禁命中数回写：面板可按条看「这条封禁拦了多少」
                let hits = st.bans.drain_hits();
                if !hits.is_empty() {
                    let pairs: Vec<serde_json::Value> = hits
                        .into_iter()
                        .map(|(id, n)| serde_json::json!({"id": id, "hits": n}))
                        .collect();
                    if let Err(e) = st.rpc.call_ok("ban.hits", serde_json::json!({"items": pairs})).await {
                        tracing::warn!("封禁命中数回写失败：{e}");
                    }
                }
            }
        });
    }

    // 兜底对账：每 60 秒重拉一次封禁表（防订阅丢事件/内核集合漂移）
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if let Err(e) = st.bans.reload(&st.rpc).await {
                    tracing::warn!("定时对账封禁表失败：{e}");
                }
            }
        });
    }

    // 管理/指标面（仅本机）
    {
        let admin = build_admin_router(state.clone());
        let addr = cfg.engine.admin_listen.clone();
        tokio::spawn(async move {
            match TcpListener::bind(&addr).await {
                Ok(l) => {
                    tracing::info!("管理面监听：{addr}");
                    if let Err(e) = axum::serve(l, admin).await {
                        tracing::warn!("管理面异常退出：{e}");
                    }
                }
                Err(e) => tracing::warn!("管理面绑定 {addr} 失败：{e}"),
            }
        });
    }

    let listener = TcpListener::bind(&cfg.engine.listen)
        .await
        .map_err(|e| format!("绑定 {} 失败：{e}", cfg.engine.listen))?;
    if let Some(pid_path) = cfg.pid_path("engine").to_str() {
        let _ = std::fs::write(pid_path, std::process::id().to_string());
    }
    tracing::info!(
        "数据面监听：{}（全局并发上限 {}，单 IP {}，上游首字节超时 {}ms）",
        cfg.engine.listen,
        cfg.engine.max_connections,
        cfg.engine.max_connections_per_ip,
        cfg.engine.upstream_header_timeout_ms
    );

    // TLS 数据面（可选）：绑定失败不阻断明文入口，但要留下明确日志
    let tls_listener = if cfg.engine.https_listen.is_empty() {
        tracing::info!("未配置 engine.https_listen，TLS 终止未启用");
        None
    } else {
        match TcpListener::bind(&cfg.engine.https_listen).await {
            Ok(l) => {
                tracing::info!(
                    "TLS 数据面监听：{}（已加载证书 {} 张，ALPN 仅 http/1.1）",
                    cfg.engine.https_listen,
                    state.certs.load().len()
                );
                Some(l)
            }
            Err(e) => {
                tracing::warn!("绑定 TLS 端口 {} 失败：{e}（TLS 终止未启用）", cfg.engine.https_listen);
                None
            }
        }
    };
    let tls_config = match &tls_listener {
        Some(_) => Some(
            rp_core::tls::server_config(Arc::new(HotCertResolver::new(state.clone())))
                .map_err(|e| format!("构建 TLS 服务端配置失败：{e}"))?,
        ),
        None => None,
    };

    let tls_future = async {
        match (tls_listener, tls_config) {
            (Some(l), Some(c)) => serve_tls_proxy(l, state.clone(), c).await,
            _ => std::future::pending::<()>().await,
        }
    };

    tokio::select! {
        _ = serve_proxy(listener, state.clone()) => {}
        _ = tls_future => {}
        _ = tokio::signal::ctrl_c() => tracing::info!("收到中断信号，退出"),
        _ = shutdown_signal() => tracing::info!("收到终止信号，退出"),
    }
    Ok(())
}

async fn handle_event(st: &Arc<AppState>, ev: RpcEvent) {
    match ev.event.as_str() {
        "ban.changed" => match st.bans.reload(&st.rpc).await {
            Ok(s) => tracing::debug!(
                "封禁表已刷新：{} 段（内核 +{} -{}）",
                s.active,
                s.kernel_added,
                s.kernel_removed
            ),
            Err(e) => tracing::warn!("刷新封禁表失败：{e}"),
        },
        "config.changed" => {
            st.reload_config().await;
            tracing::info!(
                "配置已热更新：站点 {} 规则 {} WAF {} 缓存规则 {}",
                st.sites.load().len(),
                st.rules.load().len(),
                st.waf.load().len(),
                st.cache_rules.load().len()
            );
        }
        other => tracing::debug!("忽略事件：{other}"),
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut s) = signal(SignalKind::terminate()) {
            s.recv().await;
            return;
        }
    }
    std::future::pending::<()>().await
}

#[allow(dead_code)]
fn _assert_router(_: Router) {}
