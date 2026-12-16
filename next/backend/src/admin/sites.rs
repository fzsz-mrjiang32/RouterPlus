use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::models::{Site, SiteInput};
use crate::state::AppState;
use crate::store;

/// 系统控制台作为只读的“兜底站点”排在列表首位：id=0、不可编辑、不可删除。
fn console_site(path: &str) -> Site {
    Site {
        id: 0,
        name: "系统控制台".into(),
        enabled: true,
        listen_port: None,
        server_names: Vec::new(),
        upstream_scheme: "internal".into(),
        upstream_host: "内置服务".into(),
        upstream_port: 0,
        upstream_path: path.to_string(),
        cache_enabled: false,
        cache_ttl: 0,
        created_at: 0,
        updated_at: 0,
        system: true,
    }
}

#[utoipa::path(operation_id = "list_sites", get, path = "/api/sites", tag = "sites", responses((status = 200, body = Vec<Site>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Site>>> {
    let path = st.console_path.load().as_str().to_string();
    let mut sites = store::list_sites(&st.db).await?;
    sites.insert(0, console_site(&path));
    Ok(Json(sites))
}

#[utoipa::path(operation_id = "get_site", get, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 200, body = Site)))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Site>> {
    if id == 0 {
        return Ok(Json(console_site(st.console_path.load().as_str())));
    }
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
    if id == 0 {
        return Err(AppError::BadRequest(
            "系统控制台是内置站点，请在「设置 → 控制台路径」修改".into(),
        ));
    }
    let site = store::update_site(&st.db, id, &input).await?;
    st.reload_sites().await?;
    Ok(Json(site))
}

#[utoipa::path(operation_id = "delete_site", delete, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    if id == 0 {
        return Err(AppError::BadRequest("系统控制台不可删除".into()));
    }
    store::delete_site(&st.db, id).await?;
    st.reload_sites().await?;
    Ok(StatusCode::NO_CONTENT)
}
