use std::net::SocketAddr;

use clap::{Parser, Subcommand};
use tracing_subscriber::EnvFilter;

use rp::config::Config;
use rp::state::AppState;
use rp::{admin, db};

#[derive(Parser)]
#[command(
    name = "rp",
    version,
    about = "RouterPlus++ 后端：单二进制（数据面 + 控制面 + 静态资源）"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// 启动服务
    Serve {
        /// 配置文件路径（默认 rp.toml，或 RP_CONFIG）
        #[arg(long)]
        config: Option<String>,
    },
    /// 只跑数据库迁移并建初始管理员
    Migrate {
        #[arg(long)]
        config: Option<String>,
    },
    /// 打印 OpenAPI 文档（给前端生成类型）
    Openapi,
    /// 生成口令哈希（调试 / 重置口令用）
    HashPassword { password: String },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Openapi => {
            use utoipa::OpenApi;
            println!("{}", admin::openapi::ApiDoc::openapi().to_pretty_json()?);
        }
        Cmd::HashPassword { password } => {
            println!("{}", rp::auth::hash_password(&password)?);
        }
        Cmd::Migrate { config } => {
            let cfg = load_config(config)?;
            let pool = db::connect(&cfg.db_path()).await?;
            db::ensure_admin(&pool, &cfg.data_dir, Some(&cfg.admin_password)).await?;
            println!("迁移完成：{}", cfg.db_path().display());
        }
        Cmd::Serve { config } => {
            let cfg = load_config(config)?;
            init_tracing(&cfg.log_level);
            run(cfg).await?;
        }
    }
    Ok(())
}

/// TLS 监听：自己接连接，是因为要把「本连接是 HTTPS」与协商出的 TLS 版本
/// 一起塞进请求扩展（axum-server 封装了握手，拿不到版本）。
async fn serve_tls(
    state: std::sync::Arc<AppState>,
    addr: SocketAddr,
    mut shutdown: tokio::sync::broadcast::Receiver<()>,
) -> anyhow::Result<()> {
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use hyper_util::server::conn::auto::Builder as ConnBuilder;
    use hyper_util::service::TowerToHyperService;
    use tower::ServiceExt;

    let acceptor = tokio_rustls::TlsAcceptor::from(rp::state::tls_server_config(&state));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("TLS 监听 https://{addr}");
    'accept: loop {
        let (tcp, peer) = tokio::select! {
            _ = shutdown.recv() => break 'accept,
            conn = listener.accept() => conn?,
        };
        let acceptor = acceptor.clone();
        let app = rp::app(state.clone());
        tokio::spawn(async move {
            let Ok(tls) = acceptor.accept(tcp).await else {
                return;
            };
            let version = rp::tls::version_label(tls.get_ref().1.protocol_version());
            let service = app
                .layer(axum::Extension(rp::admin::RequestScheme(true)))
                .layer(axum::Extension(rp::state::TlsInfo { version }))
                .layer(axum::Extension(axum::extract::ConnectInfo(peer)))
                .map_request(|req: axum::http::Request<hyper::body::Incoming>| {
                    req.map(axum::body::Body::new)
                });
            let service = TowerToHyperService::new(service);
            let _ = ConnBuilder::new(TokioExecutor::new())
                .serve_connection_with_upgrades(TokioIo::new(tls), service)
                .await;
        });
    }
    Ok(())
}

fn load_config(path: Option<String>) -> anyhow::Result<Config> {
    if let Some(p) = path {
        std::env::set_var("RP_CONFIG", p);
    }
    Config::load()
}

fn init_tracing(level: &str) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(level));
    tracing_subscriber::fmt().with_env_filter(filter).init();
}

async fn run(cfg: Config) -> anyhow::Result<()> {
    std::fs::create_dir_all(&cfg.data_dir)?;
    let pool = db::connect(&cfg.db_path()).await?;
    db::ensure_admin(&pool, &cfg.data_dir, Some(&cfg.admin_password)).await?;

    const TRAFFIC_QUEUE: usize = 4096;
    // 编译期不变量：事件队列容量为 0 会让 `try_send` 永远失败，所有流量明细静默丢失。
    const _: () = assert!(TRAFFIC_QUEUE > 0, "流量事件队列容量必须为正");
    let (tx, rx) = rp::traffic::channel(TRAFFIC_QUEUE);
    let state = AppState::new(cfg.clone(), pool.clone(), tx).await?;

    // 后台任务：流量落库 / 过期清理 / 封禁表定时刷新
    // 流量落库走数据面专用池：慢盘上写不动也不会拖垮控制面（#25）
    let writer = rp::traffic::spawn_writer(state.writer_db.clone(), rx, state.sample_rate.clone());
    rp::traffic::spawn_maintenance(pool.clone());
    rp::traffic::spawn_ban_reload(state.clone());
    rp::traffic::spawn_housekeeping(state.clone());

    let (version, code) = {
        #[derive(serde::Deserialize)]
        struct V {
            version: String,
            #[serde(default, rename = "versionCode")]
            version_code: i64,
        }
        match serde_json::from_str::<V>(include_str!("../../version.json")) {
            Ok(v) => (v.version, v.version_code),
            Err(_) => (env!("CARGO_PKG_VERSION").to_string(), 0),
        }
    };
    tracing::info!("RouterPlus++ {version} ({code}) 启动中");

    // 退出信号：SIGTERM / SIGINT 都走同一条优雅退出路径
    let (shutdown_tx, _) = tokio::sync::broadcast::channel::<()>(2);

    // 对外端口：管理面 + 静态资源 + 数据面 fallback
    let listen: SocketAddr = cfg.listen_addr()?;
    let app = rp::app(state.clone());
    let http_shutdown = shutdown_tx.subscribe();
    let http = tokio::spawn(async move {
        let listener = tokio::net::TcpListener::bind(listen).await?;
        tracing::info!("数据面监听 http://{listen}");
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(wait_shutdown(http_shutdown))
        .await?;
        Ok::<(), anyhow::Error>(())
    });

    // 本地管理端口：只有管理面，不代理流量
    // 本地管理端口：默认关闭（#22 之后管理面全走控制台前缀）。
    // 显式配置且只绑环回时才开，供本机排障用；对外端口永远没有管理面路由。
    let admin_task = match cfg.admin_addr()? {
        Some(addr) if addr.ip().is_loopback() => {
            let admin_app = admin::admin_routes(state.clone());
            let admin_shutdown = shutdown_tx.subscribe();
            Some(tokio::spawn(async move {
                let listener = tokio::net::TcpListener::bind(addr).await?;
                tracing::info!("管理面监听 http://{addr}（仅本机，可选）");
                axum::serve(
                    listener,
                    admin_app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .with_graceful_shutdown(wait_shutdown(admin_shutdown))
                .await?;
                Ok::<(), anyhow::Error>(())
            }))
        }
        Some(addr) => {
            return Err(anyhow::anyhow!(
                "admin_listen 只允许绑环回地址（收到 {addr}）；管理面请走控制台前缀 /_console/"
            ));
        }
        None => {
            tracing::info!("管理面独立端口未启用：管理面只通过控制台前缀访问");
            None
        }
    };

    // 可选 TLS 监听（同一套路由；SNI 证书热更新）
    let tls_task = match cfg.tls_addr() {
        Some(addr) => {
            let tls_state = state.clone();
            let tls_shutdown = shutdown_tx.subscribe();
            Some(tokio::spawn(async move {
                serve_tls(tls_state, addr, tls_shutdown).await
            }))
        }
        None => None,
    };

    // 等到退出信号：停止 accept → 等在途请求 → 排空流量队列
    wait_for_signal().await;
    tracing::info!("收到退出信号：停止接受新连接，等待在途请求");
    let _ = shutdown_tx.send(());

    let graceful = async {
        let _ = http.await;
        if let Some(task) = admin_task {
            let _ = task.await;
        }
        if let Some(task) = tls_task {
            let _ = task.await;
        }
    };
    if tokio::time::timeout(std::time::Duration::from_secs(10), graceful)
        .await
        .is_err()
    {
        tracing::warn!("优雅退出超时：仍有连接未结束");
    }

    // 排空写队列：等 writer 把已接收的事件全部落库（最多 5 秒）
    let pending = writer.wait_idle(std::time::Duration::from_secs(5)).await;
    if pending > 0 {
        state
            .metrics
            .add(&state.metrics.traffic_dropped, pending as u64);
        tracing::warn!("退出时仍有 {pending} 条流量未落库，已计入 rp_traffic_dropped_total");
    }
    tracing::info!("已退出");
    Ok(())
}

/// 等待进程退出信号（SIGTERM / SIGINT）。
async fn wait_for_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = match signal(SignalKind::terminate()) {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!("无法监听 SIGTERM：{e}");
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    let mut int = match signal(SignalKind::interrupt()) {
        Ok(s) => s,
        Err(_) => {
            let _ = term.recv().await;
            return;
        }
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
}

/// axum 的 graceful shutdown future：收到广播返回。
async fn wait_shutdown(mut rx: tokio::sync::broadcast::Receiver<()>) {
    let _ = rx.recv().await;
}
