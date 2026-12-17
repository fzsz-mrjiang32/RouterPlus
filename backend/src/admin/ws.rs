use std::sync::Arc;

use axum::extract::State;
use axum::Json;

use crate::error::AppResult;
use crate::models::WsSessionInfo;
use crate::state::AppState;

/// 进行中的 WebSocket / Upgrade 会话：前端置顶展示，轮询拿实时字节数与存活时长。
#[utoipa::path(operation_id = "list_ws_sessions", get, path = "/api/ws/sessions", tag = "traffic",
    responses((status = 200, body = Vec<WsSessionInfo>)))]
pub async fn sessions(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<WsSessionInfo>>> {
    Ok(Json(st.ws.snapshot()))
}
