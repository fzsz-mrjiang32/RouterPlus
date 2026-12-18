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
async fn serve_tls(state: std::sync::Arc<AppState>, addr: SocketAddr) -> anyhow::Result<()> {
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use hyper_util::server::conn::auto::Builder as ConnBuilder;
    use hyper_util::service::TowerToHyperService;
    use tower::ServiceExt;

    let acceptor = tokio_rustls::TlsAcceptor::from(rp::state::tls_server_config(&state));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("TLS 监听 https://{addr}");
    loop {
        let (tcp, peer) = listener.accept().await?;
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

    let (tx, rx) = rp::traffic::channel(4096);
    let state = AppState::new(cfg.clone(), pool.clone(), tx).await?;

    // 后台任务：流量落库 / 过期清理 / 封禁表定时刷新
    rp::traffic::spawn_writer(pool.clone(), rx, state.sample_rate.clone());
    rp::traffic::spawn_maintenance(pool.clone());
    rp::traffic::spawn_ban_reload(state.clone());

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

    // 对外端口：管理面 + 静态资源 + 数据面 fallback
    let listen: SocketAddr = cfg.listen_addr()?;
    let app = rp::app(state.clone());
    let http = tokio::spawn(async move {
        let listener = tokio::net::TcpListener::bind(listen).await?;
        tracing::info!("数据面监听 http://{listen}");
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await?;
        Ok::<(), anyhow::Error>(())
    });

    // 本地管理端口：只有管理面，不代理流量
    let admin_addr: SocketAddr = cfg.admin_addr()?;
    let admin_app = admin::admin_routes(state.clone());
    let admin_task = tokio::spawn(async move {
        let listener = tokio::net::TcpListener::bind(admin_addr).await?;
        tracing::info!("管理面监听 http://{admin_addr}（仅本机）");
        axum::serve(
            listener,
            admin_app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await?;
        Ok::<(), anyhow::Error>(())
    });

    // 可选 TLS 监听（同一套路由；SNI 证书热更新）
    let tls_task = match cfg.tls_addr() {
        Some(addr) => {
            let tls_state = state.clone();
            Some(tokio::spawn(
                async move { serve_tls(tls_state, addr).await },
            ))
        }
        None => None,
    };

    let http = (http, admin_task, tls_task).0;
    http.await??;
    Ok(())
}
