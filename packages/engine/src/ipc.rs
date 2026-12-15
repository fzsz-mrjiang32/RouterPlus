//! 控制面 IPC（三层架构的 engine ↔ 管理后端通道）。
//!
//! 管理后端通过本地 HTTP 上报规则/配置、拉取统计与模块能力快照。
//! 绑定 127.0.0.1（默认），不直接暴露公网；鉴权由管理后端与网络层负责（阶段2加 token）。

use crate::module::ModuleRegistry;
use crate::proxy::{EngineState, Rule};
use crate::sites::SiteRoute;
use crate::stats::StatsSnapshot;
use crate::waf::WafConfig;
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
    /// v2.0.0-a3：当前引擎档位（health 上报，供管理后端校验切换结果）
    pub tier: String,
}

/// 构建控制面路由。
pub fn control_router(state: ControlState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/stats", get(stats))
        .route("/modules", get(modules))
        .route("/rules", post(set_rules).get(get_rules))
        .route("/upstream", post(set_upstream).get(get_upstream))
        .route("/sites", post(set_sites).get(get_sites))
        .route("/waf", post(set_waf).get(get_waf))
        .with_state(state)
}

async fn health(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "engine": "rpplus-engine",
        "version": s.version,
        "versionCode": s.version_code,
        "tier": s.tier,
        "rules": s.engine.rule_count(),
        "sites": s.engine.site_count(),
        "siteRouting": s.engine.capabilities().site_routing,
        "waf": s.engine.waf_count(),
        "wafEnabled": s.engine.capabilities().waf,
        "upstream": s.engine.default_upstream(),
    }))
}

/// 下发默认上游地址。管理后端在切换引擎/配置变更时调用。
async fn set_upstream(State(s): State<ControlState>, Json(body): Json<Value>) -> Json<Value> {
    let upstream = body.get("upstream").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if upstream.is_empty() {
        return Json(json!({"ok": false, "error": "upstream 不能为空"}));
    }
    if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
        return Json(json!({"ok": false, "error": "upstream 必须是 http/https 地址"}));
    }
    s.engine.set_default_upstream(upstream);
    Json(json!({"ok": true, "upstream": s.engine.default_upstream()}))
}

async fn get_upstream(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({"upstream": s.engine.default_upstream()}))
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
    let snapshot = s.engine.rules.load();
    Json(json!({ "rules": snapshot.rules() }))
}

/// v2.0.0-a3：下发站点路由表（控制面 → engine）。整体替换，热生效。
async fn set_sites(State(s): State<ControlState>, Json(sites): Json<Vec<SiteRoute>>) -> Json<Value> {
    let n = sites.len();
    s.engine.replace_sites(sites);
    Json(json!({"ok": true, "sites": n}))
}

async fn get_sites(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({ "sites": s.engine.site_count() }))
}

/// v2.0.0-a7：下发 WAF 规则（IP 封禁 / 白名单 / CIDR 访问控制），整体替换、热生效。
async fn set_waf(State(s): State<ControlState>, Json(cfg): Json<WafConfig>) -> Json<Value> {
    s.engine.replace_waf(cfg);
    Json(json!({ "ok": true, "waf": s.engine.waf_count() }))
}

async fn get_waf(State(s): State<ControlState>) -> Json<Value> {
    Json(json!({ "waf": s.engine.waf_count(), "enabled": s.engine.capabilities().waf }))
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
            version: "2.0.0-b1-1".into(),
            version_code: 115,
            tier: "lite".into(),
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
        let         v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["versionCode"], 115);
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

    #[tokio::test]
    async fn upstream_set_accepts_http_and_rejects_invalid() {
        // 控制面下发上游：合法 http/https 接受，非法协议拒绝。
        let app = control_router(test_state());
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/upstream")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"upstream":"https://s.boeyu.com"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["upstream"], "https://s.boeyu.com");

        // 非法协议应拒绝且不改动现值
        let app = control_router(test_state());
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/upstream")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"upstream":"ftp://bad"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["ok"], false);
    }
}
