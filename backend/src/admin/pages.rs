use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::files;
use crate::models::{Page, PageInput};
use crate::state::AppState;
use crate::store;

/// 保存前确认目录真的存在：绑一个不存在的目录只会得到一个永远 404 的站点。
fn ensure_dir_exists(st: &AppState, dir: &str) -> AppResult<()> {
    let root = files::root(&st.cfg.data_dir);
    std::fs::create_dir_all(&root)
        .map_err(|e| AppError::Internal(format!("创建文件根失败：{e}")))?;
    if dir.is_empty() {
        return Ok(());
    }
    let path = files::resolve(&root, dir).map_err(|e| AppError::invalid("dir", "invalid_dir", e))?;
    let meta = std::fs::symlink_metadata(&path)
        .map_err(|_| AppError::invalid("dir", "dir_not_found", format!("目录 `{dir}` 不存在")))?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(AppError::invalid(
            "dir",
            "invalid_dir",
            format!("`{dir}` 不是普通目录"),
        ));
    }
    Ok(())
}

#[utoipa::path(operation_id = "list_pages", get, path = "/api/pages", tag = "pages",
    responses((status = 200, body = Vec<Page>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Page>>> {
    Ok(Json(store::list_pages(&st.db).await?))
}

#[utoipa::path(operation_id = "get_page", get, path = "/api/pages/{id}", tag = "pages",
    params(("id" = i64, Path, description = "Page ID")),
    responses((status = 200, body = Page), (status = 404, description = "不存在")))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Page>> {
    store::get_page(&st.db, id)
        .await?
        .map(Json)
        .ok_or_else(|| AppError::NotFound(format!("Page {id} 不存在")))
}

#[utoipa::path(operation_id = "create_page", post, path = "/api/pages", tag = "pages",
    request_body = PageInput,
    responses((status = 201, body = Page), (status = 422, description = "域名或目录不合法")))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<PageInput>,
) -> AppResult<(StatusCode, Json<Page>)> {
    ensure_dir_exists(&st, input.dir.trim().trim_matches('/'))?;
    let page = store::create_page(&st.db, &input).await?;
    st.reload_pages().await?;
    Ok((StatusCode::CREATED, Json(page)))
}

#[utoipa::path(operation_id = "update_page", put, path = "/api/pages/{id}", tag = "pages",
    params(("id" = i64, Path, description = "Page ID")),
    request_body = PageInput,
    responses((status = 200, body = Page), (status = 422, description = "域名或目录不合法")))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(input): Json<PageInput>,
) -> AppResult<Json<Page>> {
    ensure_dir_exists(&st, input.dir.trim().trim_matches('/'))?;
    let page = store::update_page(&st.db, id, &input).await?;
    st.reload_pages().await?;
    Ok(Json(page))
}

#[utoipa::path(operation_id = "delete_page", delete, path = "/api/pages/{id}", tag = "pages",
    params(("id" = i64, Path, description = "Page ID")),
    responses((status = 204), (status = 404, description = "不存在")))]
pub async fn delete(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<StatusCode> {
    store::delete_page(&st.db, id).await?;
    st.reload_pages().await?;
    Ok(StatusCode::NO_CONTENT)
}
