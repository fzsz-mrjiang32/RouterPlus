//! 核心 engine 入口：tokio 多线程运行时，同时起数据面（代理）与控制面（IPC）。
//!
//! 三层架构：
//!   管理前端(Vue) → 管理后端(NestJS/控制面) → 本 engine(数据面)
//! engine 独立进程，管理后端经控制面下发规则/配置、拉统计。

use axum::routing::any;
use axum::Router;
use rpplus_engine::config::EngineConfig;
use rpplus_engine::ipc::{control_router, ControlState};
use rpplus_engine::module::{register_default_modules, ModuleRegistry};
use rpplus_engine::proxy::{handle_request, EngineState};
use std::net::SocketAddr;
use std::sync::Arc;
use tracing::info;

#[tokio::main(flavor = "multi_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let cfg = EngineConfig::from_env();
    let workers = if cfg.worker_threads > 0 {
        cfg.worker_threads
    } else {
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4)
    };
    // 注意：flavor=multi_thread 的 worker 数由 tokio 启动前环境变量决定，
    // 这里打印实际意图值；运行期可通过 TOOLKIT 变量调（见 README）。
    info!(
        version = %cfg.version,
        version_code = cfg.version_code,
        workers = workers,
        listen = %cfg.listen_addr,
        control = %cfg.control_addr,
        "rpplus-engine 启动"
    );

    let modules = ModuleRegistry::new();
    // 内置核心能力总是装配；boeyu 是独立模块，可由 ENGINE_DISABLE_BOEYU 关闭（默认装配）。
    let enable_boeyu = std::env::var("ENGINE_DISABLE_BOEYU")
        .map(|v| v != "1" && !v.eq_ignore_ascii_case("true"))
        .unwrap_or(true);
    register_default_modules(&modules, enable_boeyu);
    info!(modules = modules.snapshot().len(), "模块装配完成");

    // 模块列表在启动时固化进 EngineState：数据面每个请求调 on_request 不需要取注册表锁
    // v2.0.0-a3：同时注入档位能力开关，站点路由等进阶能力在 Balanced/Full 才真正生效
    let engine = Arc::new(
        EngineState::new(cfg.default_upstream.clone())
            .with_capabilities(cfg.capabilities())
            .with_modules(modules.list()),
    );

    // 数据面路由：任意方法/路径 → 代理处理器
    let data_state_root = engine.clone();
    let data_state_wild = engine.clone();
    let data_app = Router::new()
        .route("/", any(move |req| proxy_handler(data_state_root.clone(), req)))
        .route("/*path", any(move |req| proxy_handler(data_state_wild.clone(), req)));

    // 控制面路由
    let control_state = ControlState {
        engine: engine.clone(),
        modules: modules.clone(),
        version: cfg.version.clone(),
        version_code: cfg.version_code,
        tier: cfg.tier.clone(),
    };
    let control_app = control_router(control_state);

    let listen_addr: SocketAddr = cfg
        .listen_addr
        .parse()
        .map_err(|e| format!("ENGINE_LISTEN 非法: {e}"))?;
    let control_addr: SocketAddr = cfg
        .control_addr
        .parse()
        .map_err(|e| format!("ENGINE_CONTROL 非法: {e}"))?;

    let data_server = tokio::net::TcpListener::bind(listen_addr).await?;
    let control_server = tokio::net::TcpListener::bind(control_addr).await?;
    info!("数据面监听 {listen_addr}，控制面监听 {control_addr}");

    tokio::select! {
        _ = axum::serve(data_server, data_app) => {},
        _ = axum::serve(control_server, control_app) => {},
        _ = tokio::signal::ctrl_c() => { info!("收到 SIGINT，engine 退出"); },
    }
    Ok(())
}

async fn proxy_handler(
    state: Arc<EngineState>,
    req: axum::extract::Request,
) -> axum::response::Response {
    match handle_request(state, req).await {
        Ok(resp) => resp,
        Err(code) => {
            // v2.0.0-a5：engine 侧失败（如上游 TLS/连接失败→502）带显式标记，
            // 让 NestJS 的 forwardToEngine 降级回稳定内核，而不是把空 body 当成功回写给客户端
            // （此前表现：切 engine 后 TLS 握手正常但全部空响应）。
            axum::response::Response::builder()
                .status(code)
                .header("x-engine-error", "1")
                .body(axum::body::Body::empty())
                .unwrap()
        }
    }
}
