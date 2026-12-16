use std::sync::Arc;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use axum::Json;

use crate::admin::{session_cookie, AuthUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::models::*;
use crate::state::AppState;

const SESSION_TTL_SECS: i64 = 7 * 86400;

/// 登录：校验口令 → 建会话 → 写 HttpOnly cookie，同时返回 token 供脚本调用。
#[utoipa::path(operation_id = "auth_login", post, path = "/api/auth/login", tag = "auth", request_body = LoginRequest, responses((status = 200, body = LoginResponse)))]
pub async fn login(
    State(st): State<Arc<AppState>>,
    Json(req): Json<LoginRequest>,
) -> AppResult<Response> {
    let Some((user_id, hash)) = auth::find_user(&st.db, req.username.trim()).await? else {
        return Err(AppError::Unauthorized);
    };
    if !auth::verify_password(&req.password, &hash) {
        return Err(AppError::Unauthorized);
    }
    let (token, expires_at) = auth::create_session(&st.db, user_id, SESSION_TTL_SECS).await?;
    let mut resp = Json(LoginResponse {
        token: token.clone(),
        username: req.username.trim().to_string(),
        expires_at,
    })
    .into_response();
    resp.headers_mut()
        .append(header::SET_COOKIE, session_cookie(&token, SESSION_TTL_SECS));
    Ok(resp)
}

#[utoipa::path(operation_id = "auth_logout", post, path = "/api/auth/logout", tag = "auth", responses((status = 204)))]
pub async fn logout(State(st): State<Arc<AppState>>, headers: HeaderMap) -> AppResult<Response> {
    if let Some(token) = crate::admin::extract_token(&headers) {
        let _ = auth::delete_session(&st.db, &token).await;
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut()
        .append(header::SET_COOKIE, session_cookie("", 0));
    Ok(resp)
}

#[utoipa::path(operation_id = "auth_me", get, path = "/api/auth/me", tag = "auth", responses((status = 200, body = MeResponse)))]
pub async fn me(Extension(user): Extension<AuthUser>) -> Json<MeResponse> {
    Json(MeResponse {
        username: user.username,
    })
}

#[derive(serde::Deserialize, utoipa::ToSchema)]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

#[utoipa::path(operation_id = "auth_change_password", post, path = "/api/auth/password", tag = "auth", request_body = ChangePasswordRequest, responses((status = 204)))]
pub async fn change_password(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    Json(req): Json<ChangePasswordRequest>,
) -> AppResult<StatusCode> {
    if req.new_password.len() < 8 {
        return Err(AppError::BadRequest("新口令至少 8 位".into()));
    }
    let Some((id, hash)) = auth::find_user(&st.db, &user.username).await? else {
        return Err(AppError::Unauthorized);
    };
    if !auth::verify_password(&req.current_password, &hash) {
        return Err(AppError::BadRequest("当前口令不正确".into()));
    }
    let new_hash = auth::hash_password(&req.new_password)?;
    auth::update_password(&st.db, id, &new_hash).await?;
    Ok(StatusCode::NO_CONTENT)
}
