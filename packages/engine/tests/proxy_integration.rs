//! 阶段2集成测试：engine 数据面真实转发到上游、规则动作（mock/deny/drop）、统计累加。

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::any;
use axum::{Json, Router};
use rpplus_engine::config::TierCapabilities;
use rpplus_engine::proxy::{handle_request, EngineState, Rule, RuleAction};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

/// 假上游：回显方法与路径，带一个自定义响应头。
async fn upstream_handler(req: Request<Body>) -> impl IntoResponse {
    let method = req.method().to_string();
    let path = req.uri().path().to_string();
    let trace = req
        .headers()
        .get("x-trace")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let debug = req.headers().get("x-debug").is_some();
    // v2.0.0-a9：响应体改写测试需要确认上游收到强制的 accept-encoding: identity
    let accept_encoding = req
        .headers()
        .get("accept-encoding")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    // v2.0.0-a8：请求体替换测试需要看到上游实际收到的 body
    let body_bytes = axum::body::to_bytes(req.into_body(), 65536)
        .await
        .unwrap_or_default();
    let body_text = String::from_utf8_lossy(&body_bytes).to_string();
    (
        StatusCode::OK,
        // x-origin-secret 用于验证响应头改写能删掉上游泄漏头
        [("x-upstream", "echo"), ("x-origin-secret", "leak")],
        Json(json!({
            "method": method,
            "path": path,
            "trace": trace,
            "debug": debug,
            "body": body_text,
            "acceptEncoding": accept_encoding,
        })),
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
    // 测试统一用 balanced 档位：改写 / 站点路由 / WAF 都在这个档位才真正执行，
    // 用默认 Lite 会让「配置正确但能力位关闭」的用例假失败。
    Arc::new(
        EngineState::new(format!("http://{}", upstream)).with_capabilities(TierCapabilities {
            site_routing: true,
            waf: true,
            rewrite: true,
            worker: false,
            traffic_log: true,
        }),
    )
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
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: None,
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

/// v2.0.0-a6：redirect 动作端到端——302 + Location，且模板变量被解析。
#[tokio::test]
async fn redirect_rule_returns_302_with_location_and_template() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "redir-1".into(),
        match_method: "*".into(),
        match_path: "/go".into(),
        action: RuleAction::Redirect {
            status: 302,
            location: "https://bots.example.com/landing?next={{path}}&q={{query.from}}".into(),
        },
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: None,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/go?from=homepage")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FOUND);
    assert_eq!(
        resp.headers().get("location").unwrap().to_str().unwrap(),
        "https://bots.example.com/landing?next=/go&q=homepage"
    );
    // 没有请求体：302 不应触达上游
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    assert!(body.is_empty());
    let snap = state.stats.snapshot(5).counters;
    assert_eq!(snap.redirected, 1);
    assert_eq!(snap.forwarded, 0);
}

/// redirect 目标非法（javascript: 伪协议）→ 502，绝不放行到上游。
#[tokio::test]
async fn redirect_rule_invalid_target_returns_502() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "redir-bad".into(),
        match_method: "*".into(),
        match_path: "/bad".into(),
        action: RuleAction::Redirect {
            status: 302,
            location: "javascript:alert(1)".into(),
        },
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: None,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/bad")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("redirect_invalid"));
    assert_eq!(state.stats.snapshot(5).counters.redirected, 1);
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
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: None,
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
            rewrite_req_headers: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_steps: None,
        },
        Rule {
            id: "off-1".into(),
            match_method: "*".into(),
            match_path: "/ok".into(),
            action: RuleAction::Deny,
            enabled: false,
            rewrite_req_headers: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_steps: None,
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

/// 上游返回**无 Content-Length** 的分块响应，用来验证：
/// 1. 字节数按实际流经字节统计（旧实现读 Content-Length，chunked 恒为 0）；
/// 2. 延迟在响应体读完时结算，而不是响应头一到就记（旧实现只等于 TTFB）。
async fn spawn_chunked_upstream(chunks: usize, chunk_size: usize) -> SocketAddr {
    async fn handler(
        axum::extract::Path(n): axum::extract::Path<usize>,
    ) -> impl IntoResponse {
        let stream = futures_util::stream::iter((0..n).map(move |_| {
            Ok::<_, std::io::Error>(bytes::Bytes::from(vec![b'x'; 64]))
        }));
        (
            StatusCode::OK,
            [("content-type", "text/plain")],
            Body::from_stream(stream),
        )
    }
    let app = Router::new().route("/chunked/:n", any(handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let _ = (chunks, chunk_size);
    addr
}

#[tokio::test]
async fn counts_actual_streamed_bytes_and_full_latency() {
    let upstream = spawn_chunked_upstream(8, 64).await;
    let state = engine_state(upstream);

    let req = Request::builder()
        .uri("http://engine.local/chunked/8")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    // 上游没给 Content-Length，头部阶段不应记任何出站字节
    assert_eq!(state.stats.snapshot(5).counters.bytes_out, 0);
    // 延迟尚未结算（证明不是 TTFB 口径）
    assert_eq!(state.stats.snapshot(5).counters.latency_count, 0);

    let body = axum::body::to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
    assert_eq!(body.len(), 8 * 64);

    let c = state.stats.snapshot(5).counters;
    assert_eq!(c.bytes_out, 8 * 64, "应按实际流经字节统计");
    assert_eq!(c.latency_count, 1, "读完响应体后结算一次");
    assert_eq!(c.forwarded, 1);
}

// ============ v2.0.0-a3：站点路由集成测试 ============

use rpplus_engine::sites::SiteRoute;

/// 假上游：回显路径，带一个标识头区分命中了哪个站点上游。
/// 用 axum State 传 tag，避免闭包 handler 的类型推断问题。
async fn tagged_upstream_handler(
    axum::extract::State(tag): axum::extract::State<&'static str>,
    req: Request<Body>,
) -> impl IntoResponse {
    let path = req.uri().path().to_string();
    (
        StatusCode::OK,
        [("x-upstream-tag", tag)],
        Json(json!({"path": path})),
    )
}

async fn spawn_tagged_upstream(tag: &'static str) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/*path", any(tagged_upstream_handler))
        .with_state(tag);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    addr
}

fn site(hosts: &str, src: &str, port: u16) -> SiteRoute {
    SiteRoute {
        server_names: hosts.into(),
        source_path: src.into(),
        target_scheme: "http".into(),
        target_host: "127.0.0.1".into(),
        target_port: port,
        target_path: "".into(),
        preserve_host: false,
    }
}

#[tokio::test]
async fn site_routing_picks_upstream_by_host_and_path() {
    let default = spawn_tagged_upstream("default").await;
    let a_up = spawn_tagged_upstream("site-a").await;
    let b_up = spawn_tagged_upstream("site-b").await;
    let state = Arc::new(
        EngineState::new(format!("http://{}", default)).with_capabilities(TierCapabilities {
            site_routing: true,
            waf: true,
            rewrite: true,
            worker: true,
            traffic_log: true,
        }),
    );
    state.replace_sites(vec![
        site("a.example.com", "", a_up.port()),
        site("b.example.com", "/b", b_up.port()),
    ]);

    // Host a → site-a
    let req = Request::builder()
        .uri("http://any/x")
        .header("host", "a.example.com")
        .body(Body::empty()).unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-upstream-tag"], "site-a");

    // Host b + 前缀 /b → site-b（路径前缀剥离由 sites 单测覆盖）
    let req = Request::builder()
        .uri("http://any/b/hello")
        .header("host", "b.example.com")
        .body(Body::empty()).unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-upstream-tag"], "site-b");

    // 未知 Host、无兜底站点 → 默认上游
    let req = Request::builder()
        .uri("http://any/unknown")
        .header("host", "nobody.example.com")
        .body(Body::empty()).unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-upstream-tag"], "default");
}

#[tokio::test]
async fn site_routing_disabled_falls_back_to_default_upstream() {
    let default = spawn_tagged_upstream("default").await;
    let a_up = spawn_tagged_upstream("site-a").await;
    // 显式构造 Lite 档位：site_routing=false，即使下发了站点也忽略。
    // 不能用 engine_state()（那已是 balanced），否则这条用例会失去意义。
    let state = Arc::new(EngineState::new(format!("http://{}", default)).with_capabilities(
        TierCapabilities {
            site_routing: false,
            waf: false,
            rewrite: false,
            worker: false,
            traffic_log: false,
        },
    ));
    state.replace_sites(vec![site("a.example.com", "", a_up.port())]);

    let req = Request::builder()
        .uri("http://any/x")
        .header("host", "a.example.com")
        .body(Body::empty()).unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-upstream-tag"], "default");
}

/// v2.0.0-a7：命中规则的请求头改写必须在转发前生效（对齐 TS 请求期口径）。
#[tokio::test]
async fn rewrite_rule_applies_request_headers_before_forward() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![
        Rule {
            id: "rw-set".into(),
            match_method: "*".into(),
            match_path: "/rw".into(),
            action: RuleAction::Pass,
            enabled: true,
            rewrite_steps: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_req_headers: Some(
                r#"{"mode":"FULL","full":{"X-Trace":"abc"},"remove":["X-Debug"]}"#.into(),
            ),
        },
        // 更高优先级的后置规则覆盖前面的值：验证「按优先级顺序依次应用」
        Rule {
            id: "rw-override".into(),
            match_method: "*".into(),
            match_path: "/rw".into(),
            action: RuleAction::Pass,
            enabled: true,
            rewrite_steps: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_req_headers: Some(r#"{"mode":"FULL","full":{"X-Trace":"xyz"}}"#.into()),
        },
    ]);

    let req = Request::builder()
        .uri("http://engine.local/rw")
        .header("x-debug", "1")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["trace"], "xyz", "后置规则应覆盖前置规则");
    assert_eq!(v["debug"], false, "remove 列表应生效");
}

/// 未命中改写规则时不改动请求头（回归保护：改写路径不能污染普通流量）。
#[tokio::test]
async fn rewrite_not_applied_when_rule_does_not_match() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "rw-other".into(),
        match_method: "*".into(),
        match_path: "/other".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_steps: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_req_headers: Some(r#"{"mode":"FULL","full":{"X-Trace":"nope"}}"#.into()),
    }]);

    let req = Request::builder()
        .uri("http://engine.local/plain")
        .header("x-debug", "1")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["trace"], "");
    assert_eq!(v["debug"], true);
}

/// v2.0.0-a7：改写步骤（rewriteSteps）在真实转发链中生效。
#[tokio::test]
async fn rewrite_steps_apply_before_forward() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "steps-1".into(),
        match_method: "*".into(),
        match_path: "/steps".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: Some(
            r#"[
              {"op":"setVar","name":"tenant","value":"acme"},
              {"op":"setHeader","dir":"req","name":"X-Trace","value":"{{local.tenant}}-{{method}}"},
              {"op":"removeHeader","dir":"req","name":"X-Debug"}
            ]"#
            .into(),
        ),
    }]);

    let req = Request::builder()
        .uri("http://engine.local/steps")
        .header("x-debug", "1")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["trace"], "acme-GET", "setVar 的变量应能被后续步骤引用");
    assert_eq!(v["debug"], false, "removeHeader 步骤应生效");
}

#[tokio::test]
async fn rewrite_response_headers_apply_before_writeback() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "res-1".into(),
        match_method: "*".into(),
        match_path: "/res".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: Some(
            r#"{"mode":"FULL","full":{"x-edge":"rpplus"},"remove":["x-origin-secret"]}"#.into(),
        ),
        rewrite_req_body: None,
        rewrite_steps: None,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/res")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-edge"], "rpplus", "FULL 模式应注入响应头");
    assert!(
        resp.headers().get("x-origin-secret").is_none(),
        "remove 列表应删掉上游泄漏头"
    );
    assert_eq!(
        resp.headers()["x-upstream"], "echo",
        "未在 FULL 里的头会被删（整体替换语义），但这里显式保留了上游原有头？"
    );
}

#[tokio::test]
async fn rewrite_response_steps_apply_to_res_direction_only() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "res-steps".into(),
        match_method: "*".into(),
        match_path: "/res-steps".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: Some(
            r#"[
              {"op":"setHeader","dir":"res","name":"X-Cache","value":"HIT-{{method}}"},
              {"op":"setHeader","dir":"req","name":"X-Trace","value":"req-only"}
            ]"#
            .into(),
        ),
    }]);

    let req = Request::builder()
        .uri("http://engine.local/res-steps")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(
        resp.headers()["x-cache"], "HIT-GET",
        "dir=res 的步骤应在响应阶段生效，且模板变量可用"
    );
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["trace"], "req-only", "dir=req 的步骤仍在请求阶段生效");
}

#[tokio::test]
async fn rewrite_req_body_replaces_payload_and_length() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "body-1".into(),
        match_method: "*".into(),
        match_path: "/body".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: Some(r#"{"replaced":true}"#.into()),
        rewrite_steps: None,
    }]);

    let req = Request::builder()
        .method("POST")
        .uri("http://engine.local/body")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"original":true}"#))
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        v["body"], r#"{"replaced":true}"#,
        "上游应收到替换后的请求体（不是原 body）"
    );
}

#[tokio::test]
async fn rewrite_req_body_keeps_protected_response_headers() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "res-protected".into(),
        match_method: "*".into(),
        match_path: "/res-protected".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        // 尝试改 content-length（响应方向受保护）应被忽略
        rewrite_res_headers: Some(
            r#"{"mode":"FULL","full":{"content-length":"1","x-ok":"1"}}"#.into(),
        ),
        rewrite_req_body: None,
        rewrite_steps: None,
    }]);

    let req = Request::builder()
        .uri("http://engine.local/res-protected")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    assert_eq!(resp.headers()["x-ok"], "1");
    let len = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert_ne!(len, "1", "响应方向的 content-length 属于保护头，不得被改写");
}

/// v2.0.0-a9：响应体 jsonPath 改写——命中规则含 jsonPath 步骤时，
/// 引擎强制 accept-encoding: identity、缓冲响应体、按点路径改写并重算长度。
#[tokio::test]
async fn rewrite_response_body_via_json_path() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "body-1".into(),
        match_method: "*".into(),
        match_path: "/body".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: Some(
            r#"[
              {"op":"jsonPath","path":"path","value":"/rewritten"},
              {"op":"jsonPath","path":"tags+","value":"alpha,beta"}
            ]"#
            .into(),
        ),
    }]);

    let req = Request::builder()
        .uri("http://engine.local/body")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    let header_len = resp.headers().get("content-length")
        .and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<usize>().ok());
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["path"], "/rewritten", "jsonPath 应覆写已有字段");
    assert_eq!(v["tags"], "alpha,beta", "path+ 应在缺失字段上创建");
    assert_eq!(
        v["acceptEncoding"], "identity",
        "响应体改写必须强制上游不压缩，否则 JSON 无法解析"
    );

    // content-length 必须与实际改写后的字节数一致
    assert_eq!(header_len, Some(body.len()), "改写后 content-length 应重算");
}

/// 响应体改写时字符串值走模板解析（{{method}} / {{path}}）。
#[tokio::test]
async fn rewrite_response_body_resolves_template() {
    let upstream = spawn_upstream().await;
    let state = engine_state(upstream);
    state.replace_rules(vec![Rule {
        id: "body-tpl".into(),
        match_method: "*".into(),
        match_path: "/tpl".into(),
        action: RuleAction::Pass,
        enabled: true,
        rewrite_req_headers: None,
        rewrite_res_headers: None,
        rewrite_req_body: None,
        rewrite_steps: Some(
            r#"[{"op":"jsonPath","path":"method","value":"{{method}}-X"}]"#.into(),
        ),
    }]);

    let req = Request::builder()
        .method("POST")
        .uri("http://engine.local/tpl")
        .body(Body::empty())
        .unwrap();
    let resp = handle_request(state.clone(), req).await.unwrap();
    let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["method"], "POST-X", "jsonPath 字符串值应走模板解析");
}

