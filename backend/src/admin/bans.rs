use std::net::IpAddr;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;

use crate::bans::parse_net;
use crate::error::{AppError, AppResult};
use crate::models::{Ban, BanCheck, BanInput};
use crate::state::AppState;
use crate::store;

#[utoipa::path(operation_id = "list_bans", get, path = "/api/bans", tag = "bans", responses((status = 200, body = Vec<Ban>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Ban>>> {
    Ok(Json(store::list_active_bans(&st.db).await?))
}

/// 新增封禁：target 支持单个 IP 或 CIDR，例如 `1.2.3.4`、`10.0.0.0/24`。
#[utoipa::path(operation_id = "create_ban", post, path = "/api/bans", tag = "bans", request_body = BanInput, responses((status = 201, body = Ban)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<BanInput>,
) -> AppResult<(StatusCode, Json<Ban>)> {
    let target = input.target.trim().to_string();
    let Some(net) = parse_net(&target) else {
        return Err(AppError::invalid(
            "target",
            "invalid_target",
            "不是合法的 IP 或 CIDR",
        ));
    };
    if !matches!(input.method.as_str(), "drop" | "status403") {
        return Err(AppError::invalid(
            "method",
            "invalid_method",
            "只能是 drop 或 status403",
        ));
    }
    if input.ttl_secs.unwrap_or(0) < 0 {
        return Err(AppError::invalid("ttlSecs", "invalid_ttl", "不能为负"));
    }
    // 存网段的规范写法（1.2.3.4 → 1.2.3.4，10.0.0.1/24 → 10.0.0.0/24）
    let canonical = net.to_string();
    let ban = store::upsert_ban(&st.db, &canonical, &input).await?;
    st.reload_bans().await?;
    Ok((StatusCode::CREATED, Json(ban)))
}

#[utoipa::path(operation_id = "delete_ban", delete, path = "/api/bans/{id}", tag = "bans", params(("id" = i64, Path, description = "封禁 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    store::delete_ban(&st.db, id).await?;
    st.reload_bans().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize)]
pub struct CheckQuery {
    pub ip: String,
}

#[utoipa::path(operation_id = "check_ban", get, path = "/api/bans/check", tag = "bans", params(("ip" = String, Query, description = "待检查的 IP")), responses((status = 200, body = BanCheck)))]
pub async fn check(
    State(st): State<Arc<AppState>>,
    Query(q): Query<CheckQuery>,
) -> AppResult<Json<BanCheck>> {
    let ip: IpAddr =
        q.ip.trim()
            .parse()
            .map_err(|_| AppError::invalid("ip", "invalid_ip", "不是合法的 IP 地址"))?;
    let hit = st.bans.load().check(ip, store::now()).cloned();
    let ban = match &hit {
        Some(e) => store::list_active_bans(&st.db)
            .await?
            .into_iter()
            .find(|b| b.id == e.id),
        None => None,
    };
    Ok(Json(BanCheck {
        ip: ip.to_string(),
        banned: hit.is_some(),
        ban,
    }))
}
