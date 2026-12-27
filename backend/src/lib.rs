pub mod acme;
pub mod admin;
pub mod attack;
pub mod auth;
pub mod bans;
pub mod bot;
pub mod cache;
pub mod compress;
pub mod config;
pub mod crypto;
pub mod db;
pub mod error;
pub mod files;
pub mod geo;
pub mod metrics;
pub mod models;
#[allow(clippy::all)]
pub mod models_gen;
pub mod nft;
pub mod pages;
pub mod procstat;
pub mod proxy;
pub mod ratelimit;
pub mod rewrite;
pub mod rules;
pub mod state;
pub mod store;
pub mod tls;
pub mod traffic;
pub mod upgrade;
pub mod ws;

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

/// 完整应用路由：管理面 + 静态资源 + 数据面（fallback）。
pub fn app(state: Arc<AppState>) -> Router {
    admin::router(state)
}

/// 纯管理面路由（本地管理端口用）：不含数据面 fallback，未匹配路径直接 404。
pub fn admin_only(state: Arc<AppState>) -> Router {
    admin::admin_routes(state)
}
