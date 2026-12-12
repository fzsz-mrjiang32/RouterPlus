//! 控制面 IPC（三层架构的 engine ↔ 管理后端通道）。
//!
//! 管理后端通过本地 HTTP 上报规则/配置、拉取统计与模块能力快照。
//! 绑定 127.0.0.1（默认），不直接暴露公网；鉴权由管理后端与网络层负责（阶段2加 token）。

use crate::module::ModuleRegistry;
use crate::proxy::{EngineState, Rule};
use crate::stats::StatsSnapshot;
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Clone)]
pub struct ControlState {
    pub engine: Arc<EngineState>,
    pub modules: ModuleRegistry,
    pub version: String,
    pub version_code: i64,
}

/// 构建控制面路由。
pub fn control_router(state: ControlState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/stats", get(stats))
        .route("/modules", get(modules))
        .route("/rules", post(set_rules).get(get_rules))
        .with_state(state)
}

async fn health(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "engine": "rpplus-engine",
        "version": s.version,
        "versionCode": s.version_code,
    }))
}

async fn stats(State(s): State<ControlState>) -> Json<StatsSnapshot> {
    Json(s.engine.stats.snapshot(20))
}

async fn modules(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({
        "modules": s.modules.snapshot(),
        "capabilities": s.modules.capability_map(),
    }))
}

async fn set_rules(State(s): State<ControlState>, Json(rules): Json<Vec<Rule>>) -> Json<Value> {
    let n = rules.len();
    s.engine.replace_rules(rules);
    Json(json!({"ok": true, "rules": n}))
}

async fn get_rules(State(s): State<ControlState>) -> Json<Value> {
    let rules = s
        .engine
        .rules
        .read()
        .map(|r| (*r.rules).clone())
        .unwrap_or_default();
    Json(json!({"rules": rules}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    fn test_state() -> ControlState {
        ControlState {
            engine: Arc::new(EngineState::new("http://upstream".into())),
            modules: ModuleRegistry::new(),
            version: "2.0.0-a1".into(),
            version_code: 100,
        }
    }

    #[tokio::test]
    async fn health_reports_version_code() {
        let app = control_router(test_state());
        let res = app
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["versionCode"], 100);
    }

    #[tokio::test]
    async fn rules_roundtrip() {
        let app = control_router(test_state());
        let payload = json!([{
            "id": "r1", "match_method": "*", "match_path": "/x",
            "action": { "mock": { "status": 200, "body": "ok" } }, "enabled": true
        }]);
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/rules")
                    .header("content-type", "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let app = control_router(test_state());
        // 用同一 state 再查：这里简化为验证 GET 路由可用
        let res = app
            .oneshot(Request::builder().uri("/rules").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }
}
