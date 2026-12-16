use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::models::{WafRule, WafRuleInput};
use crate::state::AppState;
use crate::store;

#[utoipa::path(operation_id = "list_waf_rules", get, path = "/api/waf-rules", tag = "waf", responses((status = 200, body = Vec<WafRule>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<WafRule>>> {
    Ok(Json(store::list_waf_rules(&st.db).await?))
}

#[utoipa::path(operation_id = "get_waf_rule", get, path = "/api/waf-rules/{id}", tag = "waf", params(("id" = i64, Path, description = "WAF 规则 ID")), responses((status = 200, body = WafRule)))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<WafRule>> {
    store::get_waf_rule(&st.db, id)
        .await?
        .map(Json)
        .ok_or_else(|| AppError::NotFound(format!("WAF 规则 {id} 不存在")))
}

#[utoipa::path(operation_id = "create_waf_rule", post, path = "/api/waf-rules", tag = "waf", request_body = WafRuleInput, responses((status = 201, body = WafRule)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<WafRuleInput>,
) -> AppResult<(StatusCode, Json<WafRule>)> {
    crate::waf::validate(&input)?;
    let rule = store::create_waf_rule(&st.db, &input).await?;
    st.reload_waf().await?;
    Ok((StatusCode::CREATED, Json(rule)))
}

#[utoipa::path(operation_id = "update_waf_rule", put, path = "/api/waf-rules/{id}", tag = "waf", params(("id" = i64, Path, description = "WAF 规则 ID")), request_body = WafRuleInput, responses((status = 200, body = WafRule)))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(input): Json<WafRuleInput>,
) -> AppResult<Json<WafRule>> {
    crate::waf::validate(&input)?;
    let rule = store::update_waf_rule(&st.db, id, &input).await?;
    st.reload_waf().await?;
    Ok(Json(rule))
}

#[utoipa::path(operation_id = "delete_waf_rule", delete, path = "/api/waf-rules/{id}", tag = "waf", params(("id" = i64, Path, description = "WAF 规则 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    store::delete_waf_rule(&st.db, id).await?;
    st.reload_waf().await?;
    Ok(StatusCode::NO_CONTENT)
}
