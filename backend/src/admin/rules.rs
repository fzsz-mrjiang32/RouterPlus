use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::models::{Rule, RuleInput};
use crate::state::AppState;
use crate::store;

#[utoipa::path(operation_id = "list_rules", get, path = "/api/rules", tag = "rules", responses((status = 200, body = Vec<Rule>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Rule>>> {
    Ok(Json(store::list_rules(&st.db).await?))
}

#[utoipa::path(operation_id = "get_rule", get, path = "/api/rules/{id}", tag = "rules", params(("id" = i64, Path, description = "规则 ID")), responses((status = 200, body = Rule)))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Rule>> {
    store::get_rule(&st.db, id)
        .await?
        .map(Json)
        .ok_or_else(|| AppError::NotFound(format!("规则 {id} 不存在")))
}

#[utoipa::path(operation_id = "create_rule", post, path = "/api/rules", tag = "rules", request_body = RuleInput, responses((status = 201, body = Rule)))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<RuleInput>,
) -> AppResult<(StatusCode, Json<Rule>)> {
    crate::rules::validate(&input)?;
    let rule = store::create_rule(&st.db, &input).await?;
    st.reload_rules().await?;
    Ok((StatusCode::CREATED, Json(rule)))
}

#[utoipa::path(operation_id = "update_rule", put, path = "/api/rules/{id}", tag = "rules", params(("id" = i64, Path, description = "规则 ID")), request_body = RuleInput, responses((status = 200, body = Rule)))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(input): Json<RuleInput>,
) -> AppResult<Json<Rule>> {
    crate::rules::validate(&input)?;
    let rule = store::update_rule(&st.db, id, &input).await?;
    st.reload_rules().await?;
    Ok(Json(rule))
}

#[utoipa::path(operation_id = "delete_rule", delete, path = "/api/rules/{id}", tag = "rules", params(("id" = i64, Path, description = "规则 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    store::delete_rule(&st.db, id).await?;
    st.reload_rules().await?;
    Ok(StatusCode::NO_CONTENT)
}
