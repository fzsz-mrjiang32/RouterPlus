use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::AppResult;
use crate::models::{Site, SiteInput};
use crate::state::AppState;
use crate::store;

#[utoipa::path(operation_id = "list_sites", get, path = "/api/sites", tag = "sites", responses((status = 200, body = Vec<Site>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Site>>> {
    Ok(Json(store::list_sites(&st.db).await?))
}

#[utoipa::path(operation_id = "get_site", get, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 200, body = Site)))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Site>> {
    store::get_site(&st.db, id)
        .await?
        .map(Json)
        .ok_or_else(|| crate::error::AppError::NotFound(format!("站点 {id} 不存在")))
}

#[utoipa::path(operation_id = "create_site", post, path = "/api/sites", tag = "sites", request_body = SiteInput, responses((status = 201, body = Site)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<SiteInput>,
) -> AppResult<(StatusCode, Json<Site>)> {
    let site = store::create_site(&st.db, &input).await?;
    st.reload_sites().await?;
    Ok((StatusCode::CREATED, Json(site)))
}

#[utoipa::path(operation_id = "update_site", put, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), request_body = SiteInput, responses((status = 200, body = Site)))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(input): Json<SiteInput>,
) -> AppResult<Json<Site>> {
    let site = store::update_site(&st.db, id, &input).await?;
    st.reload_sites().await?;
    Ok(Json(site))
}

#[utoipa::path(operation_id = "delete_site", delete, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    store::delete_site(&st.db, id).await?;
    st.reload_sites().await?;
    Ok(StatusCode::NO_CONTENT)
}
