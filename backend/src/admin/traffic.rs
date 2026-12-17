use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;

use crate::error::AppResult;
use crate::models::{Overview, TrafficLog};
use crate::state::AppState;
use crate::store::{self, TrafficFilter};

#[derive(Debug, Deserialize)]
pub struct LogsQuery {
    /// 最近多少分钟，默认 60
    pub minutes: Option<i64>,
    /// 最多返回条数，默认 100，上限 500
    pub limit: Option<i64>,
    pub status: Option<i64>,
    pub host: Option<String>,
    pub ip: Option<String>,
    pub path: Option<String>,
    /// 只看某个站点的流量（站点详情页用）
    pub site_id: Option<i64>,
}

#[utoipa::path(operation_id = "list_traffic_logs", get, path = "/api/traffic/logs", tag = "traffic",
    params(("minutes" = Option<i64>, Query, description = "最近多少分钟"), ("limit" = Option<i64>, Query, description = "条数上限")),
    responses((status = 200, body = Vec<TrafficLog>)))]
pub async fn logs(
    State(st): State<Arc<AppState>>,
    Query(q): Query<LogsQuery>,
) -> AppResult<Json<Vec<TrafficLog>>> {
    let minutes = q.minutes.unwrap_or(60).clamp(1, 7 * 24 * 60);
    let filter = TrafficFilter {
        since: store::now() - minutes * 60,
        limit: q.limit.unwrap_or(100),
        status: q.status,
        host: q.host.filter(|s| !s.trim().is_empty()),
        ip: q.ip.filter(|s| !s.trim().is_empty()),
        path: q.path.filter(|s| !s.trim().is_empty()),
        site_id: q.site_id,
    };
    Ok(Json(store::list_traffic_logs(&st.db, &filter).await?))
}

#[derive(Debug, Deserialize)]
pub struct OverviewQuery {
    pub minutes: Option<i64>,
}

#[utoipa::path(operation_id = "get_overview", get, path = "/api/stats/overview", tag = "stats", params(("minutes" = Option<i64>, Query, description = "统计窗口（分钟）")), responses((status = 200, body = Overview)))]
pub async fn overview(
    State(st): State<Arc<AppState>>,
    Query(q): Query<OverviewQuery>,
) -> AppResult<Json<Overview>> {
    let minutes = q.minutes.unwrap_or(60).clamp(1, 7 * 24 * 60);
    let mut ov = store::overview(&st.db, minutes).await?;
    ov.cache_entries = st.cache.len() as i64;
    ov.uptime_secs = st.uptime_secs();
    Ok(Json(ov))
}

/// 一条流量的证据内容（请求头 / 响应头 / 响应体片段 / 分阶段耗时）。
/// 没有采到证据（按采样率丢弃、或响应体不适合缓存）时返回 404 + 明确说明。
#[utoipa::path(operation_id = "traffic_detail", get, path = "/api/traffic/{id}/detail", tag = "traffic",
    params(("id" = i64, Path, description = "流量 ID")),
    responses((status = 200, body = crate::models::TrafficDetail), (status = 404, description = "没有采集到证据")))]
pub async fn detail(
    State(st): State<std::sync::Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<i64>,
) -> AppResult<axum::Json<crate::models::TrafficDetail>> {
    let row = store::get_traffic_detail(&st.db, id).await?;
    row.map(axum::Json).ok_or_else(|| {
        crate::error::AppError::NotFound(
            "这条流量没有证据内容（按采样率未采集，或响应体不是可缓冲的文本）".into(),
        )
    })
}
