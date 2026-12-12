//! 阶段2集成测试：engine 数据面真实转发到上游、规则动作（mock/deny/drop）、统计累加。

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::any;
use axum::{Json, Router};
use rpplus_engine::proxy::{handle_request, EngineState, Rule, RuleAction};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

/// 假上游：回显方法与路径，带一个自定义响应头。
async fn upstream_handler(req: Request<Body>) -> impl IntoResponse {
    let method = req.method().to_string();
    let path = req.uri().path().to_string();
    (
        StatusCode::OK,
        [("x-upstream", "echo")],
        Json(json!({"method": method, "path": path})),
    )
}

async fn spawn_upstream() -> SocketAddr {
    let app = Router::new().route("/*path", any(upstream_handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    addr
}

fn engine_state(upstream: SocketAddr) -> Arc<EngineState> {
    Arc::new(EngineState::new(format!("http://{}", upstream)))
}

#[tokio::test]
async fn forwards_request_to_upstream_and_counts() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);

    let req = Request::builder()
        .method("GET")
        .uri("http://engine.local/hello/world?x=1")
        .header("host", "engine.local")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["x-upstream"], "echo");
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["path"], "/hello/world");
    assert_eq!(v["method"], "GET");

    let snap = state.stats.snapshot(5).counters;
    assert_eq!(snap.requests, 1);
    assert_eq!(snap.forwarded, 1);
}

#[tokio::test]
async fn mock_rule_short_circuits_upstream() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "mock-1".into(),
        match_method: "*".into(),
        match_path: "/mock".into(),
        action: RuleAction::Mock {
            status: 201,
            body: "mocked-body".into(),
        },
        enabled: true,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/mock")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    assert_eq!(&body[..], b"mocked-body");
    let snap = state.stats.snapshot(5).counters;
    assert_eq!(snap.mocked, 1);
    assert_eq!(snap.forwarded, 0);
}

#[tokio::test]
async fn deny_rule_returns_403() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "deny-1".into(),
        match_method: "GET".into(),
        match_path: "/secret".into(),
        action: RuleAction::Deny,
        enabled: true,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/secret")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    assert_eq!(state.stats.snapshot(5).counters.blocked, 1);
}

#[tokio::test]
async fn drop_rule_no_response_and_disabled_rule_ignored() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![
        Rule {
            id: "drop-1".into(),
            match_method: "*".into(),
            match_path: "/blackhole".into(),
            action: RuleAction::Drop,
            enabled: true,
        },
        Rule {
            id: "off-1".into(),
            match_method: "*".into(),
            match_path: "/ok".into(),
            action: RuleAction::Deny,
            enabled: false,
        },
    ]);

    let req = Request::builder()
        .uri("http://engine.local/blackhole")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status().as_u16(), 444);
    assert_eq!(state.stats.snapshot(5).counters.dropped, 1);

    // 禁用的规则不应生效 → 正常转发
    let req = Request::builder()
        .uri("http://engine.local/ok")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(state.stats.snapshot(5).counters.forwarded, 1);
}
