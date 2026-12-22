use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;

use crate::error::{AppError, AppResult};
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
    params(
        ("minutes" = Option<i64>, Query, description = "最近多少分钟"),
        ("limit" = Option<i64>, Query, description = "条数上限"),
        ("site_id" = Option<i64>, Query, description = "只看某个站点（不传 = 全部）"),
        ("status" = Option<i64>, Query, description = "精确状态码"),
        ("host" = Option<String>, Query, description = "Host 包含"),
        ("ip" = Option<String>, Query, description = "客户端 IP 包含"),
        ("path" = Option<String>, Query, description = "路径包含")
    ),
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
pub struct IpQuery {
    pub minutes: Option<i64>,
    pub site_id: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct IpSummary {
    pub ip: String,
    pub requests: i64,
    pub blocked: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub first_seen: i64,
    pub last_seen: i64,
    pub hosts: i64,
}

/// 按 IP 聚合：流量页「按 IP」视角与封禁入口共用。
#[utoipa::path(operation_id = "list_traffic_ips", get, path = "/api/traffic/ips", tag = "traffic",
    params(
        ("minutes" = Option<i64>, Query, description = "最近多少分钟"),
        ("site_id" = Option<i64>, Query, description = "只看某个站点"),
        ("limit" = Option<i64>, Query, description = "返回条数上限")
    ),
    responses((status = 200, body = Vec<IpSummary>)))]
pub async fn ips(
    State(st): State<Arc<AppState>>,
    Query(q): Query<IpQuery>,
) -> AppResult<Json<Vec<IpSummary>>> {
    let minutes = q.minutes.unwrap_or(1440).clamp(1, 7 * 24 * 60);
    let rows = store::list_ip_summaries(
        &st.db,
        store::now() - minutes * 60,
        q.site_id,
        q.limit.unwrap_or(100),
    )
    .await?;
    Ok(Json(
        rows.into_iter()
            .map(|r| IpSummary {
                ip: r.ip,
                requests: r.requests,
                blocked: r.blocked,
                bytes_in: r.bytes_in,
                bytes_out: r.bytes_out,
                first_seen: r.first_seen,
                last_seen: r.last_seen,
                hosts: r.hosts,
            })
            .collect(),
    ))
}

#[derive(Debug, Deserialize)]
pub struct OverviewQuery {
    pub minutes: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct SeriesQuery {
    pub minutes: Option<i64>,
    /// 只看某个站点；不传 = 全部站点
    pub site_id: Option<i64>,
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

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SeriesPoint {
    pub minute: i64,
    pub requests: i64,
    pub blocked: i64,
    pub avg_ms: f64,
}

/// 回放结果：新请求的真实状态 + 追踪号 + 来源流量 id。
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplayResult {
    pub status: i64,
    pub duration_ms: i64,
    pub trace_id: String,
    pub replayed_from: i64,
}

/// 重放一条流量：按当时的方法 / 路径 / 请求头再发一次到当前站点上游。
/// 不使用缓存（`cache_status=bypass`），并把结果作为一条新流量记录（`replayedFrom`）。
#[utoipa::path(operation_id = "replay_traffic", post, path = "/api/traffic/{id}/replay", tag = "traffic",
    params(("id" = i64, Path, description = "要重放的流量 ID")),
    responses((status = 200, body = ReplayResult), (status = 404, description = "流量或站点不存在"), (status = 502, description = "上游请求失败")))]
pub async fn replay(
    State(st): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<i64>,
) -> AppResult<Json<ReplayResult>> {
    let log = store::get_traffic_log(&st.db, id)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("流量 {id} 不存在")))?;
    if log.ws {
        return Err(AppError::BadRequest(
            "WebSocket 会话不能重放：隧道没有可重建的请求".into(),
        ));
    }
    let site = st
        .sites
        .load()
        .match_host_name(&log.host)
        .cloned()
        .ok_or_else(|| {
            AppError::NotFound(format!("Host `{}` 当前没有匹配的站点，无法重放", log.host))
        })?;

    // 重建请求头与请求体：证据层的敏感头已经打码，这里再剥一遍逐跳头
    let detail = store::get_traffic_detail(&st.db, id).await?;
    let method = log
        .method
        .parse::<axum::http::Method>()
        .unwrap_or(axum::http::Method::GET);
    let has_body_method = matches!(
        method,
        axum::http::Method::POST | axum::http::Method::PUT | axum::http::Method::PATCH
    );
    let (req_body, body_captured) = match &detail {
        Some(d) => (d.req_body.clone(), d.req_body_captured),
        None => (String::new(), false),
    };
    if has_body_method && !body_captured {
        return Err(AppError::invalid(
            "id",
            "body_not_captured",
            "这次请求的请求体没有被采集（二进制 / 超长 / 未走文本采样），无法按原语义重放",
        ));
    }
    let mut headers = axum::http::HeaderMap::new();
    if let Some(detail) = &detail {
        if let Ok(list) = serde_json::from_str::<Vec<(String, String)>>(&detail.req_headers) {
            for (name, value) in list {
                let lower = name.to_ascii_lowercase();
                if crate::proxy::is_hop_by_hop(&lower)
                    || matches!(
                        lower.as_str(),
                        "host" | "content-length" | "cookie" | "authorization" | "content-encoding"
                    )
                {
                    continue;
                }
                if let (Ok(n), Ok(v)) = (
                    axum::http::HeaderName::from_bytes(name.as_bytes()),
                    axum::http::HeaderValue::from_str(&value),
                ) {
                    headers.append(n, v);
                }
            }
        }
    }

    let base = format!(
        "{}://{}:{}{}",
        site.upstream_scheme,
        site.upstream_host,
        site.upstream_port,
        site.upstream_path.trim_end_matches('/')
    );
    let mut url = format!("{base}{}", log.path);
    if !log.query.is_empty() {
        url.push('?');
        url.push_str(&log.query);
    }
    let mut req = axum::http::Request::builder()
        .method(method.clone())
        .uri(&url)
        .body(axum::body::Body::from(req_body.clone()))
        .map_err(|e| AppError::Internal(format!("重建请求失败：{e}")))?;
    *req.headers_mut() = headers;
    if body_captured {
        if let Ok(v) = axum::http::HeaderValue::from_str(&req_body.len().to_string()) {
            req.headers_mut()
                .insert(axum::http::header::CONTENT_LENGTH, v);
        }
    }

    let started = std::time::Instant::now();
    let resp = st
        .http
        .request(req)
        .await
        .map_err(|e| AppError::BadGateway(format!("重放失败：{e}")))?;
    let status = resp.status().as_u16();
    let duration_ms = started.elapsed().as_millis() as i64;
    let trace_id = crate::traffic::new_trace_id();

    let event = crate::traffic::TrafficEvent {
        ts: store::now(),
        ip: log
            .ip
            .parse()
            .unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED)),
        method: method.as_str().to_string(),
        host: log.host.clone(),
        path: log.path.clone(),
        query: log.query.clone(),
        status,
        bytes_in: log.bytes_in.max(0) as u64,
        bytes_out: 0,
        duration_ms: duration_ms as u64,
        site_id: Some(site.id),
        blocked: false,
        ua: format!("{} (replay)", log.ua),
        rule_id: None,
        ws: false,
        proxy_addr: log.proxy_addr.clone(),
        tls_version: log.tls_version.clone(),
        cache_status: "bypass".into(),
        compressed: String::new(),
        upstream_ms: duration_ms as u64,
        trace_id: trace_id.clone(),
        replayed_from: Some(id),
        country: log.country.clone(),
        asn: log.asn,
        bot_score: log.bot_score as i32,
        detail: None,
    };
    crate::traffic::emit(&st.traffic_tx, &st.metrics, event);

    Ok(Json(ReplayResult {
        status: status as i64,
        duration_ms,
        trace_id,
        replayed_from: id,
    }))
}

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StatsSeries {
    pub minutes: i64,
    pub buckets: Vec<SeriesPoint>,
    /// CPU 使用率（%），自上一点以来的平均
    pub cpu_percent: f64,
    /// 常驻内存（字节）
    pub mem_bytes: i64,
    /// SQLite 忙等累计次数
    pub db_busy: i64,
}

/// 概览折线图数据：按分钟的请求/拦截/平均响应时间 + 进程资源快照。
#[utoipa::path(operation_id = "stats_series", get, path = "/api/stats/series", tag = "stats",
    params(
        ("minutes" = Option<i64>, Query, description = "统计窗口（分钟，默认 60）"),
        ("site_id" = Option<i64>, Query, description = "只看某个站点（不传 = 全部）")
    ),
    responses((status = 200, body = StatsSeries)))]
pub async fn series(
    State(st): State<std::sync::Arc<AppState>>,
    Query(q): Query<SeriesQuery>,
) -> AppResult<axum::Json<StatsSeries>> {
    let minutes = q.minutes.unwrap_or(60).clamp(5, 24 * 60);
    let since_minute = (crate::store::now() - minutes * 60) / 60;
    let site = q.site_id;

    let agg: Vec<(i64, i64)> = match site {
        Some(id) => {
            sqlx::query_as(
                "SELECT minute, SUM(requests) FROM traffic_agg WHERE minute >= ? AND site_id = ? GROUP BY minute ORDER BY minute",
            )
            .bind(since_minute)
            .bind(id)
            .fetch_all(&st.db)
            .await?
        }
        None => {
            sqlx::query_as(
                "SELECT minute, SUM(requests) FROM traffic_agg WHERE minute >= ? GROUP BY minute ORDER BY minute",
            )
            .bind(since_minute)
            .fetch_all(&st.db)
            .await?
        }
    };

    let dur: Vec<(i64, f64)> = match site {
        Some(id) => {
            sqlx::query_as(
                "SELECT ts / 60 AS m, AVG(duration_ms) FROM traffic_logs WHERE ts >= ? AND site_id = ? GROUP BY m",
            )
            .bind(since_minute * 60)
            .bind(id)
            .fetch_all(&st.db)
            .await?
        }
        None => {
            sqlx::query_as(
                "SELECT ts / 60 AS m, AVG(duration_ms) FROM traffic_logs WHERE ts >= ? GROUP BY m",
            )
            .bind(since_minute * 60)
            .fetch_all(&st.db)
            .await?
        }
    };

    let blocked: Vec<(i64, i64)> = match site {
        Some(id) => {
            sqlx::query_as(
                "SELECT ts / 60 AS m, COUNT(*) FROM traffic_logs WHERE blocked = 1 AND ts >= ? AND site_id = ? GROUP BY m",
            )
            .bind(since_minute * 60)
            .bind(id)
            .fetch_all(&st.db)
            .await?
        }
        None => {
            sqlx::query_as(
                "SELECT ts / 60 AS m, COUNT(*) FROM traffic_logs WHERE blocked = 1 AND ts >= ? GROUP BY m",
            )
            .bind(since_minute * 60)
            .fetch_all(&st.db)
            .await?
        }
    };

    use std::collections::BTreeMap;
    let mut map: BTreeMap<i64, SeriesPoint> = BTreeMap::new();
    for (m, req) in agg {
        map.entry(m)
            .or_insert(SeriesPoint {
                minute: m,
                requests: 0,
                blocked: 0,
                avg_ms: 0.0,
            })
            .requests = req;
    }
    for (m, ms) in dur {
        map.entry(m)
            .or_insert(SeriesPoint {
                minute: m,
                requests: 0,
                blocked: 0,
                avg_ms: 0.0,
            })
            .avg_ms = (ms * 10.0).round() / 10.0;
    }
    for (m, b) in blocked {
        map.entry(m)
            .or_insert(SeriesPoint {
                minute: m,
                requests: 0,
                blocked: 0,
                avg_ms: 0.0,
            })
            .blocked = b;
    }

    let (cpu_percent, mem_bytes) = crate::procstat::snapshot();
    Ok(axum::Json(StatsSeries {
        minutes,
        buckets: map.into_values().collect(),
        cpu_percent: (cpu_percent * 10.0).round() / 10.0,
        mem_bytes: mem_bytes as i64,
        db_busy: crate::store::db_busy() as i64,
    }))
}
