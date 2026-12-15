//! 管理面板进程：REST API + 静态资源反代。
//!
//! 面板不直接碰数据库：所有读写都走 sqlite 服务的 RPC，
//! 这样「控制台重启」不会影响数据面，也不会出现两个进程同时写 SQLite。

mod acme;
mod api;
mod auth;
mod graphql;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::config::Config;
use rp_core::rpc::RpcClient;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

pub struct PanelState {
    pub cfg: Config,
    pub rpc: RpcClient,
    pub engine_url: String,
    pub static_url: String,
    pub static_addr: String,
    pub client: Client<HttpConnector, axum::body::Body>,
}

fn main() {
    let cfg = Config::load();
    let filter = format!("rp_panel={},info", cfg.log_level);
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_target(false)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(e) = rt.block_on(run(cfg)) {
        eprintln!("[rp-panel] 启动失败：{e}");
        std::process::exit(1);
    }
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

fn load_or_create_password(cfg: &Config) -> (String, Option<PathBuf>) {
    if !cfg.panel.admin_password.is_empty() {
        return (cfg.panel.admin_password.clone(), None);
    }
    let path = std::path::Path::new(&cfg.data_dir).join("admin-password");
    if let Ok(text) = std::fs::read_to_string(&path) {
        let pw = text.trim().to_string();
        if !pw.is_empty() {
            return (pw, None);
        }
    }
    let pw = auth::random_hex(9);
    let _ = std::fs::create_dir_all(&cfg.data_dir);
    let _ = std::fs::write(&path, &pw);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    (pw, Some(path))
}

async fn run(cfg: Config) -> Result<(), String> {
    let rpc = connect_rpc(&cfg.sock_path("sqlite"), 50).await?;

    // 首次启动生成管理员口令，或按配置/环境变量重置口令（每次启动重算随机盐）
    let (password, created_path) = load_or_create_password(&cfg);
    if let Some(p) = &created_path {
        tracing::warn!("已生成管理员口令并写入 {}（请妥善保管）", p.display());
    }
    let salt = auth::random_hex(16);
    let hash = auth::hash_password(&salt, &password);
    // 显式配置了 admin_password（env/配置文件）时，该口令即唯一有效口令，清掉旧库 bcrypt 哈希；
    // 未显式配置时保留旧哈希作为兼容回退，避免迁移后旧口令失效。
    let explicit_password = !cfg.panel.admin_password.is_empty();
    rpc.call_ok(
        "admin.ensure",
        serde_json::json!({"username": "admin", "salt": salt, "hash": hash, "clear_legacy": explicit_password}),
    )
    .await
    .map_err(|e| format!("初始化管理员账号失败：{e}"))?;

    let static_url = cfg.panel.static_upstream.trim_end_matches('/').to_string();
    let static_addr = static_url
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .to_string();
    let engine_admin = format!("http://{}", cfg.engine.admin_listen);

    let state = Arc::new(PanelState {
        cfg: cfg.clone(),
        rpc,
        engine_url: engine_admin,
        static_url,
        static_addr,
        client: Client::builder(TokioExecutor::new()).build_http(),
    });

    // ACME 续期后台任务：每 6 小时扫描即将到期的 acme 证书并续签
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
            ticker.tick().await; // 首次立即触发
            loop {
                ticker.tick().await;
                match acme::renew_due(&st).await {
                    Ok(n) if n > 0 => tracing::info!("ACME 续期检查完成：续签 {n} 张"),
                    Ok(_) => {}
                    Err(e) => tracing::debug!("ACME 续期检查跳过：{e}"),
                }
            }
        });
    }

    let public: Router<Arc<PanelState>> = Router::new()
        .route("/api/health", get(api::health))
        // 兼容入口：deploy/update 与旧脚本打 /health，返回同一份产品版本健康体
        .route("/health", get(api::health))
        .route("/api/auth/login", post(api::login))
        // 控制台兼容入口：前端到底座同域，无需改构建产物
        .route("/auth/login", post(api::login_compat));

    let protected: Router<Arc<PanelState>> = Router::new()
        .route("/api/auth/logout", post(api::logout))
        .route("/api/auth/me", get(api::me))
        .route("/api/bans", get(api::list_bans).post(api::add_ban).delete(api::delete_ban))
        .route("/api/bans/check", get(api::check_ip))
        .route(
            "/api/whitelist",
            get(api::list_whitelist).post(api::add_whitelist).delete(api::delete_whitelist),
        )
        .route("/api/sites", get(api::list_sites).post(api::upsert_site).delete(api::delete_site))
        .route("/api/rules", get(api::list_rules).post(api::upsert_rule).delete(api::delete_rule))
        .route("/api/waf", get(api::list_waf).post(api::upsert_waf).delete(api::delete_waf))
        .route("/api/certs", get(api::list_certs).post(api::create_self_signed_cert).delete(api::delete_cert))
        .route("/api/certs/upload", post(api::upload_cert))
        .route("/api/stats/overview", get(api::overview))
        .route("/api/stats/logs", get(api::traffic_logs))
        .route("/api/engine/status", get(api::engine_status))
        .route("/api/audit", get(api::list_audit))
        .route("/graphql", post(graphql::handler))
        .route("/auth/logout", post(api::logout_compat))
        .route("/auth/me", get(api::me_compat))
        .route("/managed-files/folders", get(api::compat_ok).post(api::compat_ok))
        .route("/managed-files/upload", post(api::compat_ok))
        .route("/rule-asset/upload", post(api::compat_ok))
        .route("/ota/apply", post(api::compat_ok))
        .route("/replay", post(api::compat_ok))
        .layer(middleware::from_fn_with_state(state.clone(), auth::require_auth));

    let app = Router::new()
        .merge(public)
        .merge(protected)
        .fallback(static_handler)
        .with_state(state);

    let listener = TcpListener::bind(&cfg.panel.listen)
        .await
        .map_err(|e| format!("绑定 {} 失败：{e}", cfg.panel.listen))?;
    if let Some(pid_path) = cfg.pid_path("panel").to_str() {
        let _ = std::fs::write(pid_path, std::process::id().to_string());
    }
    tracing::info!("管理面板监听：{}（静态资源上游 {}）", cfg.panel.listen, cfg.panel.static_upstream);

    tokio::select! {
        r = axum::serve(listener, app) => {
            if let Err(e) = r { tracing::warn!("面板服务退出：{e}"); }
        }
        _ = tokio::signal::ctrl_c() => tracing::info!("收到中断信号，退出"),
        _ = shutdown_signal() => tracing::info!("收到终止信号，退出"),
    }
    Ok(())
}

/// 非 /api 请求交给静态文件服务；未知 /api 返回 JSON 404
async fn static_handler(State(st): State<Arc<PanelState>>, req: Request) -> Response {
    if req.uri().path().starts_with("/api") {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({"ok": false, "error": "接口不存在"})),
        )
            .into_response();
    }
    api::proxy_static(&st, req).await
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
