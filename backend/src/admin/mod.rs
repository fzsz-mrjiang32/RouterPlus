pub mod apikeys;
pub mod auth;
pub mod bans;
pub mod certs;
pub mod files;
pub mod openapi;
pub mod pages;
pub mod rules;
pub mod sites;
pub mod system;
pub mod traffic;
pub mod users;
pub mod ws;

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::Router;
use tower::ServiceExt;

use crate::error::AppError;
use crate::state::AppState;

/// 已登录用户（中间件写入 request extensions）。
#[derive(Clone, Debug)]
pub struct AuthUser {
    pub id: i64,
    pub username: String,
    /// admin | viewer；viewer 只能读
    pub role: String,
}

pub const SESSION_COOKIE: &str = "rp_session";

/// TLS 监听器注入的请求协议标记，用于决定 Cookie 是否加 `Secure`。
#[derive(Clone, Copy, Debug)]
pub struct RequestScheme(pub bool);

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

/// 只有 admin 能碰的管理操作（账号/密钥）。
pub fn ensure_admin(user: &AuthUser) -> Result<(), AppError> {
    if user.role == "admin" {
        Ok(())
    } else {
        Err(AppError::Forbidden("需要管理员权限".into()))
    }
}

/// 路径 → 资源名（API Key 的 scope 用 `<resource>:<read|write>` 表达）。
fn resource_of(path: &str) -> Option<&'static str> {
    let rest = path.trim_start_matches('/');
    let rest = rest.strip_prefix("api/").unwrap_or(rest);
    let head = rest.split('/').next().unwrap_or("");
    Some(match head {
        "sites" => "sites",
        "rules" => "rules",
        "bans" => "bans",
        "traffic" | "stats" | "ws" => "traffic",
        "certs" => "certs",
        "files" => "files",
        "pages" => "pages",
        "settings" | "cache" => "settings",
        "users" => "users",
        "api-keys" => "apikeys",
        "metrics" => "metrics",
        "auth" => "auth",
        "system" | "openapi.json" | "health" => "system",
        _ => return None,
    })
}

/// 这个 Key 的 scopes 能不能做 `resource:level` 这件事（C5.2 / §5）。
fn scopes_allow(scopes: &[String], resource: Option<&str>, level: &str) -> bool {
    if scopes.iter().any(|s| s == "admin") {
        return true;
    }
    let Some(resource) = resource else {
        return false;
    };
    if scopes.iter().any(|s| s == &format!("{resource}:{level}")) {
        return true;
    }
    // write 隐含 read
    if level == "read" && scopes.iter().any(|s| s == &format!("{resource}:write")) {
        return true;
    }
    level == "read" && scopes.iter().any(|s| s == "read")
}

/// 鉴权中间件：未登录返回 401。
pub async fn require_auth(
    State(st): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Result<Response, AppError> {
    let token = extract_token(req.headers()).ok_or(AppError::Unauthorized)?;
    // 会话（管理员/只读账号）与长期 API Key 最终都归一到 (id, username, role)
    let mut key_scopes: Option<Vec<String>> = None;
    let (id, username, role) = if token.starts_with("npk_") {
        let key = crate::store::find_api_key(&st.db, &crate::auth::token_hash(&token))
            .await?
            .ok_or(AppError::Unauthorized)?;
        if key
            .expires_at
            .map(|e| e <= crate::store::now())
            .unwrap_or(false)
        {
            return Err(AppError::Unauthorized);
        }
        let key_id = key.id;
        let st2 = st.clone();
        tokio::spawn(async move {
            let _ = crate::store::touch_api_key(&st2.db, key_id).await;
        });
        let role = if key.scopes.iter().any(|s| s == "admin") {
            "admin"
        } else {
            "viewer"
        };
        key_scopes = Some(key.scopes.clone());
        (0, format!("key:{}", key.name), role.to_string())
    } else {
        crate::auth::verify_session(&st.db, &token)
            .await?
            .ok_or(AppError::Unauthorized)?
    };
    if let Some(scopes) = &key_scopes {
        // API Key：按资源 + 动作判定，不再用「admin/read」一刀切
        let read = matches!(
            *req.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        );
        let level = if read { "read" } else { "write" };
        let resource = resource_of(req.uri().path());
        if !scopes_allow(scopes, resource, level) {
            return Err(AppError::Forbidden(format!(
                "API Key 缺少 {}:{} 权限（scopes: {}）",
                resource.unwrap_or("?"),
                level,
                scopes.join(", ")
            )));
        }
    } else {
        // 只读账号：除改自己口令/登出之外，写操作一律 403
        let read_only_ok = req.method() == axum::http::Method::GET
            || req.method() == axum::http::Method::HEAD
            || req.uri().path().starts_with("/api/auth/");
        if role != "admin" && !read_only_ok {
            return Err(AppError::Forbidden("只读账号不能执行写操作".into()));
        }
    }
    req.extensions_mut().insert(AuthUser { id, username, role });
    Ok(next.run(req).await)
}

pub fn session_cookie(token: &str, max_age: i64, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static("rp_session="))
}

/// 对外 fallback：普通请求走数据面；命中当前控制台前缀的请求分发到面板。
///
/// 之所以放在 fallback 而不是 middleware：axum 的 middleware 在路由匹配之后运行，
/// 改写 URI 不会改变命中的路由；而控制台路径是运行时可改的，不能写死在路由表里。
async fn console_fallback(State(st): State<Arc<AppState>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let prefix = st.console_path.load().as_str().to_string();

    if path == prefix {
        return Redirect::to(&format!("{prefix}/")).into_response();
    }
    // 根路径：站点或 Page 接手时照常服务，只有谁都不接手才跳控制台
    if path == "/" {
        let (host, port) = crate::proxy::host_port_of(req.headers(), req.uri());
        if st.sites.load().match_host(&host, port).is_some()
            || st.pages.load().match_host(&host).is_some()
        {
            return crate::proxy::handle(State(st), req).await;
        }
        return Redirect::to(&format!("{prefix}/")).into_response();
    }
    // 根路径 /api/* 与 /metrics：有站点或 Page 接手这个 Host 时，它属于**数据面**；
    // 谁都不接手（本地管理、探活、还没配站点）才按管理面处理。
    if path == "/api" || path.starts_with("/api/") || path == "/metrics" {
        let (host, port) = crate::proxy::host_port_of(req.headers(), req.uri());
        let data_plane_owns = st.sites.load().match_host(&host, port).is_some()
            || st.pages.load().match_host(&host).is_some();
        if data_plane_owns {
            return crate::proxy::handle(State(st), req).await;
        }
        if let Some(api) = st.api_router.get() {
            return match api.clone().oneshot(req).await {
                Ok(resp) => resp,
                Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "内部错误").into_response(),
            };
        }
    }

    let Some(rest) = path.strip_prefix(&prefix).and_then(|s| s.strip_prefix('/')) else {
        return crate::proxy::handle(State(st), req).await;
    };

    // 前端所有接口都带控制台前缀：改写回根路径后交给管理面 Router。
    let is_api = rest == "api"
        || rest.starts_with("api/")
        || rest == "auth"
        || rest.starts_with("auth/")
        || rest == "health"
        || rest.starts_with("health/")
        || rest == "metrics";
    if is_api {
        let query = req
            .uri()
            .query()
            .map(|q| format!("?{q}"))
            .unwrap_or_default();
        let mut req = req;
        if let Ok(uri) = format!("/{rest}{query}").parse() {
            *req.uri_mut() = uri;
        }
        if let Some(api) = st.api_router.get() {
            return match api.clone().oneshot(req).await {
                Ok(resp) => resp,
                Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "内部错误").into_response(),
            };
        }
    }
    serve_console_file(&st, rest).await
}

/// 控制台静态资源：直接读前端产物；未知路径回落到 index.html（SPA hash 路由）。
async fn serve_console_file(st: &Arc<AppState>, rest: &str) -> Response {
    let index = st.cfg.web_dir.join("index.html");
    if !index.exists() {
        return (
            StatusCode::OK,
            format!(
                "控制台前端未构建：{} 不存在，请先执行 pnpm build\n",
                index.display()
            ),
        )
            .into_response();
    }
    let rel = if rest.is_empty() { "index.html" } else { rest };
    let safe = rel
        .split('/')
        .all(|s| !s.is_empty() && s != "." && s != ".." && !s.contains('\\'));
    let file = if safe {
        st.cfg.web_dir.join(rel)
    } else {
        index.clone()
    };
    // 实际服务的文件（未命中时是 index.html）：Content-Type 必须按它判断
    let (file, spa, served) = if file.is_file() {
        (file, false, rel)
    } else {
        (index.clone(), true, "index.html")
    };
    match tokio::fs::read(&file).await {
        Ok(bytes) => {
            let mut resp = Response::new(Body::from(bytes));
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(crate::files::mime_for(served)),
            );
            if spa {
                resp.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            }
            resp
        }
        Err(_) => (StatusCode::NOT_FOUND, "页面不存在").into_response(),
    }
}

/// 根路径重定向到当前控制台路径（随设置热改）。
async fn root_redirect(State(st): State<Arc<AppState>>) -> Redirect {
    Redirect::to(&format!("{}/", st.console_path.load().as_str()))
}

/// 对外监听端口上**只**挂公共路由：健康检查 / 指标 / OpenAPI / 运行信息。
///
/// 受保护的管理面路由不在这里——否则任何站点自己的 `/api/*` 都会被管理面抢走
/// （见 issue #22）。对外端口的管理面请求统一由 `console_fallback` 分发：
/// 控制台前缀下的照常处理；根路径 `/api/*` 只在「没有任何站点/Page 接手这个 Host」时才算管理面。
fn public_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/health", get(system::health))
        .route("/api/health", get(system::health))
        .route("/api/openapi.json", get(openapi::serve))
        .route("/api/system/info", get(system::info))
        .route("/api/auth/session", get(auth::session))
}

/// 管理面 + 静态资源路由（不含数据面 fallback），本地管理端口直接用这个。
fn base_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let protected = Router::new()
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/me", get(auth::me))
        .route("/api/auth/password", post(auth::change_password))
        .route(
            "/api/auth/avatar",
            axum::routing::put(auth::set_avatar).delete(auth::clear_avatar),
        )
        .route("/api/sites", get(sites::list).post(sites::create))
        .route(
            "/api/sites/{id}",
            get(sites::get_one).put(sites::update).delete(sites::delete),
        )
        .route("/api/rules", get(rules::list).post(rules::create))
        .route("/api/rules/order", axum::routing::put(rules::reorder))
        .route(
            "/api/rules/{id}",
            get(rules::get_one).put(rules::update).delete(rules::delete),
        )
        .route("/api/bans", get(bans::list).post(bans::create))
        .route("/api/bans/{id}", axum::routing::delete(bans::delete))
        .route("/api/bans/check", get(bans::check))
        .route("/api/users", get(users::list).post(users::create))
        .route(
            "/api/users/{id}",
            axum::routing::put(users::update).delete(users::delete),
        )
        .route("/api/api-keys", get(apikeys::list).post(apikeys::create))
        .route("/api/api-keys/{id}", axum::routing::delete(apikeys::delete))
        .route("/api/traffic/logs", get(traffic::logs))
        .route("/api/traffic/ips", get(traffic::ips))
        .route("/api/traffic/{id}/detail", get(traffic::detail))
        .route("/api/traffic/{id}/replay", post(traffic::replay))
        .route("/api/ws/sessions", get(ws::sessions))
        .route("/api/stats/overview", get(traffic::overview))
        .route("/api/stats/series", get(traffic::series))
        .route("/api/certs", get(certs::list).post(certs::upload))
        .route("/api/certs/self-signed", post(certs::self_signed))
        .route("/api/certs/{id}", axum::routing::delete(certs::delete))
        .route(
            "/api/settings",
            get(system::get_settings).put(system::put_settings),
        )
        .route("/api/cache/clear", post(system::clear_cache))
        .route(
            "/api/files",
            get(files::list)
                .post(files::create_dir)
                .delete(files::delete),
        )
        .route(
            "/api/files/content",
            get(files::download).put(files::upload),
        )
        .route("/api/pages", get(pages::list).post(pages::create))
        .route("/api/geo/reload", post(pages::reload_geo))
        .route(
            "/api/pages/{id}",
            get(pages::get_one).put(pages::update).delete(pages::delete),
        )
        .route("/metrics", get(system::metrics))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_auth,
        ));

    let public = Router::new()
        .route("/health", get(system::health))
        .route("/api/health", get(system::health))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/session", get(auth::session))
        .route("/api/openapi.json", get(openapi::serve))
        .route("/api/system/info", get(system::info));

    Router::new().merge(public).merge(protected)
}

/// 管理面路由（无数据面 fallback），本地管理端口用；同时缓存给控制台别名分发。
pub fn admin_routes(state: Arc<AppState>) -> Router {
    // 管理端口没有数据面，根路径直接跳到控制台
    let api = base_routes(state.clone())
        .route("/", get(root_redirect))
        .with_state(state.clone());
    let _ = state.api_router.set(api.clone());
    api
}

/// 完整路由：管理面 + 控制台静态资源 + 数据面 fallback，监听对外端口。
pub fn router(state: Arc<AppState>) -> Router {
    // 先把管理面 Router 缓存下来，fallback 里才能把 <consolePath>/api/* 分发过去。
    let _ = admin_routes(state.clone());
    public_routes().fallback(console_fallback).with_state(state)
}
