use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Extension;
use axum::Json;

use crate::admin::{ensure_admin, AuthUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::models::{User, UserInput, UserUpdate};
use crate::state::AppState;
use crate::store;

const VALID_ROLES: [&str; 2] = ["admin", "viewer"];

fn check_role(role: &str) -> AppResult<()> {
    if VALID_ROLES.contains(&role) {
        Ok(())
    } else {
        Err(AppError::invalid(
            "role",
            "invalid_role",
            "只能是 admin 或 viewer",
        ))
    }
}

fn check_password(pw: &str) -> AppResult<()> {
    if pw.len() < 8 {
        return Err(AppError::invalid("password", "weak_password", "至少 8 位"));
    }
    Ok(())
}

#[utoipa::path(operation_id = "list_users", get, path = "/api/users", tag = "users", responses((status = 200, body = Vec<User>)))]
pub async fn list(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<Vec<User>>> {
    ensure_admin(&user)?;
    Ok(Json(store::list_users(&st.db).await?))
}

#[utoipa::path(operation_id = "create_user", post, path = "/api/users", tag = "users", request_body = UserInput, responses((status = 201, body = User)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<UserInput>,
) -> AppResult<(StatusCode, Json<User>)> {
    ensure_admin(&user)?;
    let username = input.username.trim().to_string();
    if username.is_empty() || username.len() > 32 {
        return Err(AppError::invalid(
            "username",
            "invalid_username",
            "长度需在 1~32 之间",
        ));
    }
    if !username
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Err(AppError::invalid(
            "username",
            "invalid_username",
            "只能包含字母、数字与 - _ .",
        ));
    }
    check_role(&input.role)?;
    check_password(&input.password)?;
    let hash = auth::hash_password(&input.password)?;
    let created = store::create_user(&st.db, &username, &hash, &input.role).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[utoipa::path(operation_id = "update_user", put, path = "/api/users/{id}", tag = "users", request_body = UserUpdate, params(("id" = i64, Path, description = "账号 ID")), responses((status = 200, body = User)))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Extension(actor): Extension<AuthUser>,
    Path(id): Path<i64>,
    Json(input): Json<UserUpdate>,
) -> AppResult<Json<User>> {
    ensure_admin(&actor)?;
    let Some(target) = store::get_user(&st.db, id).await? else {
        return Err(AppError::NotFound("账号不存在".into()));
    };
    if let Some(role) = input.role.as_deref() {
        check_role(role)?;
        // 不能把最后一个管理员降级，否则没人能再进控制台
        if target.role == "admin" && role != "admin" && store::count_admins(&st.db).await? <= 1 {
            return Err(AppError::Conflict("至少保留一个管理员".into()));
        }
    }
    let hash = match input.password.as_deref() {
        Some(pw) => {
            check_password(pw)?;
            Some(auth::hash_password(pw)?)
        }
        None => None,
    };
    store::update_user(&st.db, id, hash.as_deref(), input.role.as_deref()).await?;
    // 改他人口令即吊销其全部会话
    if hash.is_some() {
        auth::revoke_user_sessions(&st.db, id, None).await?;
    }
    let updated = store::get_user(&st.db, id)
        .await?
        .ok_or_else(|| AppError::NotFound("账号不存在".into()))?;
    Ok(Json(updated))
}

#[utoipa::path(operation_id = "delete_user", delete, path = "/api/users/{id}", tag = "users", params(("id" = i64, Path, description = "账号 ID")), responses((status = 204)))]
pub async fn delete(
    State(st): State<Arc<AppState>>,
    Extension(actor): Extension<AuthUser>,
    Path(id): Path<i64>,
) -> AppResult<impl IntoResponse> {
    ensure_admin(&actor)?;
    let Some(target) = store::get_user(&st.db, id).await? else {
        return Err(AppError::NotFound("账号不存在".into()));
    };
    if actor.id == target.id {
        return Err(AppError::Conflict("不能删除当前登录的账号".into()));
    }
    if target.role == "admin" && store::count_admins(&st.db).await? <= 1 {
        return Err(AppError::Conflict("至少保留一个管理员".into()));
    }
    store::delete_user(&st.db, id).await?;
    Ok(StatusCode::NO_CONTENT)
}
