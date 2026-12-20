use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;

use crate::error::{AppError, AppResult};
use crate::files::{self, FileEntry};
use crate::state::AppState;

fn root(st: &AppState) -> std::path::PathBuf {
    files::root(&st.cfg.data_dir)
}

fn invalid(e: String) -> AppError {
    AppError::invalid("path", "invalid_path", e)
}

#[derive(Debug, Deserialize)]
pub struct PathQuery {
    pub path: Option<String>,
}

#[utoipa::path(operation_id = "list_files", get, path = "/api/files", tag = "files",
    params(("path" = Option<String>, Query, description = "相对路径，空 = 根目录")),
    responses((status = 200, body = Vec<FileEntry>)))]
pub async fn list(
    State(st): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> AppResult<Json<Vec<FileEntry>>> {
    let root = root(&st);
    std::fs::create_dir_all(&root)
        .map_err(|e| AppError::Internal(format!("创建文件根失败：{e}")))?;
    let entries = files::list(&root, q.path.as_deref().unwrap_or("")).map_err(invalid)?;
    Ok(Json(entries))
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewDir {
    pub path: String,
}

#[utoipa::path(operation_id = "create_file_dir", post, path = "/api/files", tag = "files",
    request_body = NewDir, responses((status = 201)))]
pub async fn create_dir(
    State(st): State<Arc<AppState>>,
    Json(input): Json<NewDir>,
) -> AppResult<StatusCode> {
    let root = root(&st);
    std::fs::create_dir_all(&root)
        .map_err(|e| AppError::Internal(format!("创建文件根失败：{e}")))?;
    files::create_dir(&root, &input.path).map_err(invalid)?;
    Ok(StatusCode::CREATED)
}

#[derive(Debug, Deserialize)]
pub struct UploadQuery {
    /// 目标目录（相对根）
    pub path: Option<String>,
    /// 单段文件名
    pub name: String,
}

#[utoipa::path(operation_id = "upload_file", put, path = "/api/files/content", tag = "files",
    params(
        ("path" = Option<String>, Query, description = "目标目录"),
        ("name" = String, Query, description = "文件名")
    ),
    request_body(content = Vec<u8>, description = "原始字节"),
    responses((status = 201), (status = 422, description = "路径或大小不合法")))]
pub async fn upload(
    State(st): State<Arc<AppState>>,
    Query(q): Query<UploadQuery>,
    body: Body,
) -> AppResult<StatusCode> {
    let bytes = axum::body::to_bytes(body, files::MAX_FILE_BYTES as usize + 1)
        .await
        .map_err(|_| AppError::invalid("body", "too_large", "文件超过 10 MiB"))?;
    if bytes.len() as u64 > files::MAX_FILE_BYTES {
        return Err(AppError::invalid("body", "too_large", "文件超过 10 MiB"));
    }
    let root = root(&st);
    std::fs::create_dir_all(&root)
        .map_err(|e| AppError::Internal(format!("创建文件根失败：{e}")))?;
    files::create_file(&root, q.path.as_deref().unwrap_or(""), &q.name, &bytes).map_err(invalid)?;
    Ok(StatusCode::CREATED)
}

#[utoipa::path(operation_id = "download_file", get, path = "/api/files/content", tag = "files",
    params(("path" = String, Query, description = "文件相对路径")),
    responses((status = 200, description = "文件内容"), (status = 422, description = "路径不合法")))]
pub async fn download(
    State(st): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> AppResult<Response> {
    let path = q.path.unwrap_or_default();
    let root = root(&st);
    let (mut file, len) = files::open_file(&root, &path).map_err(invalid)?;
    use std::io::Read;
    let mut bytes = Vec::with_capacity(len as usize);
    file.read_to_end(&mut bytes)
        .map_err(|e| AppError::Internal(format!("读取失败：{e}")))?;
    let name = path.rsplit('/').next().unwrap_or("download");
    let disposition = format!("attachment; filename=\"{}\"", name.replace('"', ""));
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, disposition.as_str()),
        ],
        bytes,
    )
        .into_response())
}

#[utoipa::path(operation_id = "delete_file", delete, path = "/api/files", tag = "files",
    params(("path" = String, Query, description = "文件或空目录的相对路径")),
    responses((status = 204), (status = 422, description = "路径不合法")))]
pub async fn delete(
    State(st): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> AppResult<StatusCode> {
    let root = root(&st);
    files::delete(&root, &q.path.unwrap_or_default()).map_err(invalid)?;
    Ok(StatusCode::NO_CONTENT)
}
