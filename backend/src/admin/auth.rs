use std::sync::Arc;

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use axum::Json;

use crate::admin::{session_cookie, AuthUser, RequestScheme};
use crate::auth;
use crate::error::{AppError, AppResult};
use base64::Engine as _;

use crate::models::*;
use crate::state::AppState;
use crate::store;

const SESSION_TTL_SECS: i64 = 7 * 86400;

// 编译期不变量：会话 TTL 为正且不超过 30 天，防「改 0 秒导致永远登不上」或
// 「改成超大值导致失效会话长期有效」。
const _: () = assert!(
    SESSION_TTL_SECS > 0 && SESSION_TTL_SECS <= 30 * 86400,
    "会话 TTL 必须在 1 秒..=30 天之间"
);

/// 登录：限速 → 校验口令 → 建会话 → 写 HttpOnly cookie（HTTPS 下带 Secure）。
#[utoipa::path(operation_id = "auth_login", post, path = "/api/auth/login", tag = "auth", request_body = LoginRequest, responses((status = 200, body = LoginResponse)))]
pub async fn login(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    scheme: Option<Extension<RequestScheme>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> AppResult<Response> {
    let username = req.username.trim().to_string();
    let ip = st.client_ip(peer.ip(), &headers);
    let ip_key = format!("ip:{ip}");
    let user_key = format!("user:{}", username.to_ascii_lowercase());

    // 撞库防护：IP 与账号任一被锁就拒绝，并告诉客户端多久后再试
    for key in [&ip_key, &user_key] {
        if let Some(secs) = st.login_limiter.retry_after(key) {
            return Err(AppError::TooManyRequests(
                secs,
                format!("登录尝试过于频繁，请 {secs} 秒后再试"),
            ));
        }
    }

    let found = auth::find_user(&st.db, &username).await?;
    // 账号不存在也跑一次 Argon2，避免用响应时间枚举用户名
    let ok = match &found {
        Some((_, hash)) => auth::verify_password(&req.password, hash),
        None => {
            auth::verify_password(&req.password, auth::dummy_hash());
            false
        }
    };
    let Some((user_id, _hash)) = found.filter(|_| ok) else {
        st.login_limiter.fail(&ip_key);
        st.login_limiter.fail(&user_key);
        return Err(AppError::Unauthorized);
    };

    st.login_limiter.success(&ip_key);
    st.login_limiter.success(&user_key);

    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let (token, expires_at) =
        auth::create_session(&st.db, user_id, SESSION_TTL_SECS, &ip.to_string(), ua).await?;
    let role = auth::find_user_role(&st.db, user_id).await?;
    let mut resp = Json(LoginResponse {
        token: token.clone(),
        username,
        role,
        avatar: store::get_avatar(&st.db, user_id).await?,
        expires_at,
    })
    .into_response();
    let secure = request_is_https(&st, peer, &headers, scheme.as_ref());
    resp.headers_mut().append(
        header::SET_COOKIE,
        session_cookie(&token, SESSION_TTL_SECS, secure),
    );
    Ok(resp)
}

/// 请求是否走 HTTPS：TLS 标记优先；X-Forwarded-Proto 只在对端是可信反代时采信。
fn request_is_https(
    st: &AppState,
    peer: SocketAddr,
    headers: &HeaderMap,
    scheme: Option<&Extension<RequestScheme>>,
) -> bool {
    let tls = scheme.map(|Extension(s)| s.0).unwrap_or(false);
    st.request_is_https(peer.ip(), headers, tls)
}

#[utoipa::path(operation_id = "auth_logout", post, path = "/api/auth/logout", tag = "auth", responses((status = 204)))]
pub async fn logout(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    scheme: Option<Extension<RequestScheme>>,
    headers: HeaderMap,
) -> AppResult<Response> {
    if let Some(token) = crate::admin::extract_token(&headers) {
        let _ = auth::delete_session(&st.db, &token).await;
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    let secure = request_is_https(&st, peer, &headers, scheme.as_ref());
    resp.headers_mut()
        .append(header::SET_COOKIE, session_cookie("", 0, secure));
    Ok(resp)
}

#[utoipa::path(operation_id = "auth_me", get, path = "/api/auth/me", tag = "auth", responses((status = 200, body = MeResponse)))]
pub async fn me(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<MeResponse>> {
    Ok(Json(MeResponse {
        avatar: store::get_avatar(&st.db, user.id).await?,
        username: user.username,
        role: user.role,
    }))
}

/// 会话探测：**永远 200**，只回答「现在有没有有效会话」。
///
/// 前端启动时先打这个，再决定要不要打 `/api/auth/me`——否则每次未登录打开控制台，
/// 浏览器都会留一条红色 401（#27）。
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionProbe {
    pub authenticated: bool,
}

#[utoipa::path(operation_id = "auth_session", get, path = "/api/auth/session", tag = "auth",
    responses((status = 200, body = SessionProbe)))]
pub async fn session(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Json<SessionProbe> {
    let authenticated = match crate::admin::extract_token(&headers) {
        Some(token) => match auth::verify_session(&st.db, &token).await {
            Ok(found) => found.is_some(),
            Err(_) => false,
        },
        None => false,
    };
    Json(SessionProbe { authenticated })
}

const AVATAR_LIMIT: usize = 256 * 1024;

/// 设置头像：只接受 data:image/(png|jpeg|webp|gif);base64, 且解码后 ≤ 256 KiB。
#[utoipa::path(operation_id = "set_avatar", put, path = "/api/auth/avatar", tag = "auth",
    request_body = AvatarInput,
    responses((status = 204), (status = 422, description = "格式或大小不合法")))]
pub async fn set_avatar(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<AvatarInput>,
) -> AppResult<StatusCode> {
    let raw = input.data_url.trim();
    let Some((meta, payload)) = raw.split_once(";base64,") else {
        return Err(AppError::invalid(
            "dataUrl",
            "invalid_avatar",
            "必须是 data:image/...;base64 格式",
        ));
    };
    let mime_ok = matches!(
        meta,
        "data:image/png" | "data:image/jpeg" | "data:image/webp" | "data:image/gif"
    );
    if !mime_ok {
        return Err(AppError::invalid(
            "dataUrl",
            "invalid_avatar",
            "只支持 PNG / JPEG / WebP / GIF",
        ));
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload) else {
        return Err(AppError::invalid(
            "dataUrl",
            "invalid_avatar",
            "base64 解码失败",
        ));
    };
    if bytes.is_empty() || bytes.len() > AVATAR_LIMIT {
        return Err(AppError::invalid(
            "dataUrl",
            "invalid_avatar",
            "头像大小必须在 1 B ~ 256 KiB 之间",
        ));
    }
    store::set_avatar(&st.db, user.id, raw).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// 清除头像，回到用户名首字母。
#[utoipa::path(operation_id = "clear_avatar", delete, path = "/api/auth/avatar", tag = "auth", responses((status = 204)))]
pub async fn clear_avatar(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<StatusCode> {
    store::set_avatar(&st.db, user.id, "").await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

#[utoipa::path(operation_id = "auth_change_password", post, path = "/api/auth/password", tag = "auth", request_body = ChangePasswordRequest, responses((status = 204)))]
pub async fn change_password(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    headers: HeaderMap,
    Json(req): Json<ChangePasswordRequest>,
) -> AppResult<StatusCode> {
    if req.new_password.len() < 8 {
        return Err(AppError::invalid(
            "newPassword",
            "weak_password",
            "至少 8 位",
        ));
    }
    let Some((id, hash)) = auth::find_user(&st.db, &user.username).await? else {
        return Err(AppError::Unauthorized);
    };
    if !auth::verify_password(&req.current_password, &hash) {
        return Err(AppError::invalid(
            "currentPassword",
            "wrong_password",
            "当前口令不正确",
        ));
    }
    let new_hash = auth::hash_password(&req.new_password)?;
    auth::update_password(&st.db, id, &new_hash).await?;
    // 改口令即踢掉其它设备上的旧会话，只保留当前这条
    let keep = crate::admin::extract_token(&headers);
    let revoked = auth::revoke_user_sessions(&st.db, id, keep.as_deref()).await?;
    if revoked > 0 {
        tracing::info!("改口令后吊销了 {revoked} 个其它会话");
    }
    Ok(StatusCode::NO_CONTENT)
}
