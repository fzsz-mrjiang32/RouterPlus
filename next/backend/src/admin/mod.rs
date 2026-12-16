pub mod auth;
pub mod bans;
pub mod certs;
pub mod openapi;
pub mod rules;
pub mod sites;
pub mod system;
pub mod traffic;
pub mod waf;

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use tower_http::services::{ServeDir, ServeFile};

use crate::error::AppError;
use crate::state::AppState;

/// 已登录用户（中间件写入 request extensions）。
#[derive(Clone, Debug)]
pub struct AuthUser {
    pub id: i64,
    pub username: String,
}

pub const SESSION_COOKIE: &str = "rp_session";

/// 从 `Authorization: Bearer <token>` 或 cookie 里取会话令牌。
pub fn extract_token(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(t) = v.strip_prefix("Bearer ") {
            return Some(t.trim().to_string());
        }
    }
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    cookie.split(';').find_map(|part| {
        let part = part.trim();
        part.strip_prefix(&format!("{SESSION_COOKIE}="))
            .map(str::to_string)
    })
}

/// 鉴权中间件：未登录返回 401。
pub async fn require_auth(
    State(st): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Result<Response, AppError> {
    let token = extract_token(req.headers()).ok_or(AppError::Unauthorized)?;
    let (id, username) = crate::auth::verify_session(&st.db, &token)
        .await?
        .ok_or(AppError::Unauthorized)?;
    req.extensions_mut().insert(AuthUser { id, username });
    Ok(next.run(req).await)
}

pub fn session_cookie(token: &str, max_age: i64) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static("rp_session="))
}

/// 管理面 + 静态资源路由（不含数据面 fallback），本地管理端口直接用这个。
fn base_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let protected = Router::new()
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/me", get(auth::me))
        .route("/api/auth/password", post(auth::change_password))
        .route("/api/sites", get(sites::list).post(sites::create))
        .route(
            "/api/sites/{id}",
            get(sites::get_one).put(sites::update).delete(sites::delete),
        )
        .route("/api/rules", get(rules::list).post(rules::create))
        .route(
            "/api/rules/{id}",
            get(rules::get_one).put(rules::update).delete(rules::delete),
        )
        .route("/api/waf-rules", get(waf::list).post(waf::create))
        .route(
            "/api/waf-rules/{id}",
            get(waf::get_one).put(waf::update).delete(waf::delete),
        )
        .route("/api/bans", get(bans::list).post(bans::create))
        .route("/api/bans/{id}", axum::routing::delete(bans::delete))
        .route("/api/bans/check", get(bans::check))
        .route("/api/traffic/logs", get(traffic::logs))
        .route("/api/stats/overview", get(traffic::overview))
        .route("/api/certs", get(certs::list).post(certs::upload))
        .route("/api/certs/self-signed", post(certs::self_signed))
        .route("/api/certs/{id}", axum::routing::delete(certs::delete))
        .route(
            "/api/settings",
            get(system::get_settings).put(system::put_settings),
        )
        .route("/api/cache/clear", post(system::clear_cache))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_auth,
        ));

    let public = Router::new()
        .route("/health", get(system::health))
        .route("/api/health", get(system::health))
        .route("/api/auth/login", post(auth::login))
        .route("/api/openapi.json", get(openapi::serve))
        .route("/api/system/info", get(system::info));

    let mut app = Router::new().merge(public).merge(protected);

    // 控制台静态资源：SPA，未知路径回落到 index.html
    let console_path = state.cfg.console_path.clone();
    let index = state.cfg.web_dir.join("index.html");
    if index.exists() {
        let serve = ServeDir::new(&state.cfg.web_dir).not_found_service(ServeFile::new(&index));
        app = app.nest_service(&console_path, serve);
    } else {
        let hint = Arc::new(format!(
            "控制台前端未构建：{} 不存在，请先执行 pnpm build",
            index.display()
        ));
        let route = format!("{console_path}/");
        app = app.route(
            &route,
            get(move || {
                let hint = hint.clone();
                async move { (axum::http::StatusCode::OK, format!("{hint}\n")) }
            }),
        );
    }
    // 根路径跳到控制台
    let root_target = format!("{console_path}/");
    app = app.route(
        "/",
        get(move || {
            let target = root_target.clone();
            async move {
                (
                    axum::http::StatusCode::FOUND,
                    [(
                        axum::http::header::LOCATION,
                        axum::http::HeaderValue::from_str(&target)
                            .unwrap_or_else(|_| axum::http::HeaderValue::from_static("/")),
                    )],
                )
            }
        }),
    );

    app
}

/// 管理面 + 静态资源（无数据面 fallback），本地管理端口用。
pub fn admin_routes(state: Arc<AppState>) -> Router {
    base_routes(state.clone()).with_state(state)
}

/// 完整路由：管理面 + 静态资源 + 数据面 fallback，监听对外端口。
pub fn router(state: Arc<AppState>) -> Router {
    base_routes(state.clone())
        .fallback(crate::proxy::handle)
        .with_state(state)
}
