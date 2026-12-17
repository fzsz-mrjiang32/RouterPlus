use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Extension;
use axum::Json;

use crate::admin::{ensure_admin, AuthUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::models::{self, ApiKey, ApiKeyCreated, ApiKeyInput};
use crate::state::AppState;
use crate::store;

/// `npk_` + 40 位 hex；库里只存 sha256，明文只在创建响应里出现一次。
fn new_key() -> String {
    format!("npk_{}", auth::random_token(20))
}

const RESOURCES: [&str; 9] = [
    "sites", "rules", "waf", "bans", "traffic", "certs", "settings", "users", "apikeys",
];

fn check_scopes(scopes: &[String]) -> AppResult<()> {
    if scopes.is_empty() {
        return Err(AppError::invalid(
            "scopes",
            "invalid_scopes",
            "至少给一个 scope：admin、read 或 <resource>:<read|write>",
        ));
    }
    for s in scopes {
        if matches!(s.as_str(), "admin" | "read") {
            continue;
        }
        let ok = s
            .split_once(':')
            .map(|(res, level)| RESOURCES.contains(&res) && matches!(level, "read" | "write"))
            .unwrap_or(false);
        if !ok {
            return Err(AppError::invalid(
                "scopes",
                "invalid_scopes",
                format!(
                    "未知 scope `{s}`：用 admin / read，或 <resource>:<read|write>，resource ∈ {:?}",
                    RESOURCES
                ),
            ));
        }
    }
    Ok(())
}

#[utoipa::path(operation_id = "list_api_keys", get, path = "/api/api-keys", tag = "api-keys", responses((status = 200, body = Vec<ApiKey>)))]
pub async fn list(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
) -> AppResult<Json<Vec<models::ApiKey>>> {
    ensure_admin(&user)?;
    Ok(Json(store::list_api_keys(&st.db).await?))
}

#[utoipa::path(operation_id = "create_api_key", post, path = "/api/api-keys", tag = "api-keys", request_body = ApiKeyInput, responses((status = 201, body = ApiKeyCreated)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    Json(input): Json<ApiKeyInput>,
) -> AppResult<(StatusCode, Json<ApiKeyCreated>)> {
    ensure_admin(&user)?;
    let name = input.name.trim().to_string();
    if name.is_empty() || name.len() > 64 {
        return Err(AppError::invalid(
            "name",
            "invalid_name",
            "长度需在 1~64 之间",
        ));
    }
    check_scopes(&input.scopes)?;
    if input.expires_in_days.unwrap_or(0) < 0 {
        return Err(AppError::invalid(
            "expiresInDays",
            "invalid_expiry",
            "不能为负",
        ));
    }
    let key = new_key();
    let prefix: String = key.chars().take(12).collect();
    let expires_at = input
        .expires_in_days
        .filter(|d| *d > 0)
        .map(|d| store::now() + d * 86400);
    let meta = store::create_api_key(
        &st.db,
        &name,
        &prefix,
        &auth::token_hash(&key),
        &input.scopes,
        expires_at,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(ApiKeyCreated { key, meta })))
}

#[utoipa::path(operation_id = "delete_api_key", delete, path = "/api/api-keys/{id}", tag = "api-keys", params(("id" = i64, Path, description = "密钥 ID")), responses((status = 204)))]
pub async fn delete(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<AuthUser>,
    Path(id): Path<i64>,
) -> AppResult<impl IntoResponse> {
    ensure_admin(&user)?;
    store::delete_api_key(&st.db, id).await?;
    Ok(StatusCode::NO_CONTENT)
}
