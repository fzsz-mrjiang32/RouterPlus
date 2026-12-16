use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Json;
use axum::Router;
use serde_json::{json, Value};

use rp::config::Config;
use rp::state::AppState;
use rp::{db, traffic};

struct Harness {
    base: String,
    upstream_port: u16,
    upstream_hits: Arc<AtomicUsize>,
    _dir: tempfile::TempDir,
}

async fn start_upstream() -> (SocketAddr, Arc<AtomicUsize>) {
    let hits = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/ok",
            get(|State(hits): State<Arc<AtomicUsize>>| async move {
                hits.fetch_add(1, Ordering::SeqCst);
                "hello-upstream"
            }),
        )
        .route("/", get(|| async { "root" }))
        // 按 Accept-Language 变体，用于验证 Vary 语义
        .route(
            "/vary",
            get(|headers: HeaderMap| async move {
                let lang = headers
                    .get("accept-language")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("none")
                    .to_string();
                let mut resp = (StatusCode::OK, format!("lang={lang}")).into_response();
                resp.headers_mut()
                    .insert("vary", HeaderValue::from_static("Accept-Language"));
                resp
            }),
        )
        // 回显上游收到的头，用于验证逐跳头剥离与 X-Forwarded-For
        .route(
            "/echo",
            get(|headers: HeaderMap| async move {
                let mut map = serde_json::Map::new();
                for (k, v) in headers.iter() {
                    map.insert(k.as_str().to_string(), json!(v.to_str().unwrap_or("")));
                }
                Json(Value::Object(map))
            }),
        )
        .with_state(hits.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (addr, hits)
}

async fn start_app() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config {
        listen: "127.0.0.1:0".into(),
        tls_listen: String::new(),
        admin_listen: "127.0.0.1:0".into(),
        data_dir: dir.path().join("data"),
        web_dir: dir.path().join("web"),
        traffic_sample_rate: 1.0,
        admin_password: "test-pass".into(),
        ..Config::default()
    };
    std::fs::create_dir_all(&cfg.data_dir).unwrap();
    std::fs::create_dir_all(&cfg.web_dir).unwrap();
    std::fs::write(cfg.web_dir.join("index.html"), "rp-test-console").unwrap();

    let pool = db::connect(&cfg.db_path()).await.unwrap();
    db::ensure_admin(&pool, &cfg.data_dir, Some(&cfg.admin_password))
        .await
        .unwrap();
    let (tx, rx) = traffic::channel(1024);
    let state = AppState::new(cfg.clone(), pool.clone(), tx).await.unwrap();
    traffic::spawn_writer(pool.clone(), rx, state.sample_rate.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = rp::app(state);
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let (upstream_addr, hits) = start_upstream().await;
    Harness {
        base: format!("http://{addr}"),
        upstream_port: upstream_addr.port(),
        upstream_hits: hits,
        _dir: dir,
    }
}

async fn login(client: &reqwest::Client, base: &str) -> String {
    let resp = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({"username": "admin", "password": "test-pass"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    body["token"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn health_and_auth_flow() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    let health: Value = client
        .get(format!("{}/api/health", h.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    assert_eq!(health["service"], "routerplus");

    // 未登录访问受保护接口 → 401
    let resp = client
        .get(format!("{}/api/sites", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 错误口令 → 401
    let resp = client
        .post(format!("{}/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "wrong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 正确口令 → 200 + token，且带 token 可访问
    let token = login(&client, &h.base).await;
    let resp = client
        .get(format!("{}/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let me: Value = client
        .get(format!("{}/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["username"], "admin");
}

#[tokio::test]
async fn site_crud_and_proxy_pipeline() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    // 站点
    let site: Value = client
        .post(format!("{}/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "demo",
            "serverNames": ["test.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let site_id = site["id"].as_i64().unwrap();

    // 代理转发
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "test.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "hello-upstream");

    // 未匹配站点 → 404
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "unknown.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);

    // 规则：block + mock
    for rule in [
        json!({"name": "block-admin", "siteId": site_id, "matchPath": "/admin", "action": "block"}),
        json!({"name": "mock-api", "siteId": site_id, "matchPath": "/mock", "action": "mock", "status": 201, "target": "{\"ok\":true}"}),
    ] {
        let resp = client
            .post(format!("{}/api/rules", h.base))
            .bearer_auth(&token)
            .json(&rule)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }
    let resp = client
        .get(format!("{}/admin/x", h.base))
        .header("host", "test.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
    let resp = client
        .get(format!("{}/mock/x", h.base))
        .header("host", "test.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    assert_eq!(resp.text().await.unwrap(), "{\"ok\":true}");

    // WAF：拦截 .env
    let resp = client
        .post(format!("{}/api/waf-rules", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "dotenv", "kind": "path", "pattern": ".env", "action": "block"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let resp = client
        .get(format!("{}/.env", h.base))
        .header("host", "test.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);

    // 流量：等后台批量落库
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    let logs: Vec<Value> = client
        .get(format!("{}/api/traffic/logs?minutes=5", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!logs.is_empty(), "应记录到流量明细");
    assert!(logs
        .iter()
        .any(|l| l["host"] == "test.local" && l["status"] == 200));

    let ov: Value = client
        .get(format!("{}/api/stats/overview?minutes=5", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ov["requests"].as_i64().unwrap() >= 1);
    assert_eq!(ov["activeSites"], 1);
}

#[tokio::test]
async fn cache_and_ban_api() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let _: Value = client
        .post(format!("{}/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "cached",
            "serverNames": ["cache.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
            "cacheEnabled": true,
            "cacheTtl": 60,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let before = h.upstream_hits.load(Ordering::SeqCst);
    let r1 = client
        .get(format!("{}/ok", h.base))
        .header("host", "cache.local")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.headers().get("x-cache").unwrap(), "MISS");
    let r2 = client
        .get(format!("{}/ok", h.base))
        .header("host", "cache.local")
        .send()
        .await
        .unwrap();
    assert_eq!(r2.headers().get("x-cache").unwrap(), "HIT");
    assert_eq!(r2.text().await.unwrap(), "hello-upstream");
    assert_eq!(
        h.upstream_hits.load(Ordering::SeqCst),
        before + 1,
        "第二次应命中缓存不回源"
    );

    // 封禁 API
    let ban: Value = client
        .post(format!("{}/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "203.0.113.9", "reason": "测试", "ttlSecs": 60}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ban_id = ban["id"].as_i64().unwrap();

    let check: Value = client
        .get(format!("{}/api/bans/check?ip=203.0.113.9", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check["banned"], true);

    let resp = client
        .delete(format!("{}/api/bans/{ban_id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let check: Value = client
        .get(format!("{}/api/bans/check?ip=203.0.113.9", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check["banned"], false);
}

#[tokio::test]
async fn console_path_is_configurable_and_system_site_is_immutable() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    // 默认前缀可直接打开面板，接口也能挂在前缀下
    let resp = client
        .get(format!("{}/_console/", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert!(resp.text().await.unwrap().contains("rp-test-console"));
    let resp = client
        .get(format!("{}/_console/api/health", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // 根路径跳到当前前缀
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = no_redirect.get(&h.base).send().await.unwrap();
    assert_eq!(resp.status(), 303);
    assert_eq!(resp.headers().get("location").unwrap(), "/_console/");

    let token = login(&client, &h.base).await;

    // 系统控制台作为只读兜底站点排第一，不可删除/修改
    let sites: Vec<Value> = client
        .get(format!("{}/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sites[0]["id"], 0);
    assert_eq!(sites[0]["system"], true);
    assert_eq!(sites[0]["upstreamPath"], "/_console");
    assert_eq!(
        client
            .delete(format!("{}/api/sites/0", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        client
            .put(format!("{}/api/sites/0", h.base))
            .bearer_auth(&token)
            .json(&json!({"name": "x", "upstreamHost": "x"}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    // 热改路径：旧路径立刻失效，新路径的页面与 API 都可用
    let saved: Value = client
        .put(format!("{}/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"consolePath": "/_admin"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["consolePath"], "/_admin");

    let resp = client
        .get(format!("{}/_admin/", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert!(resp.text().await.unwrap().contains("rp-test-console"));
    let resp = client
        .get(format!("{}/_admin/api/health", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let resp = client
        .post(format!("{}/_admin/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "test-pass"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let resp = client
        .get(format!("{}/_console/", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404, "旧路径应回落数据面并无站点命中");

    // 内部前缀不允许外部直达
    let resp = client
        .get(format!("{}/__rp_console/", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);

    // 非法路径被拒绝，设置保持不变
    let resp = client
        .put(format!("{}/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"consolePath": "/api"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let settings: Value = client
        .get(format!("{}/api/settings", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["consolePath"], "/_admin");
}

async fn create_site(client: &reqwest::Client, base: &str, token: &str, body: Value) {
    let resp = client
        .post(format!("{base}/api/sites"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201, "建站点失败：{:?}", resp.text().await);
}

/// 站点命中时 `/` 必须回源；只有没有站点接手时才跳控制台。
#[tokio::test]
async fn site_root_is_proxied_instead_of_redirected() {
    let h = start_app().await;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "root-site",
            "serverNames": ["test.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let resp = client
        .get(format!("{}/", h.base))
        .header("host", "test.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "站点首页不应被控制台跳转接管");
    assert_eq!(resp.text().await.unwrap(), "root");

    // 没有站点接手 → 仍然跳控制台
    let resp = client
        .get(format!("{}/", h.base))
        .header("host", "unknown.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 303);
    assert_eq!(resp.headers().get("location").unwrap(), "/_console/");
}

/// `Vary` 不同的变体不能互相串味。
#[tokio::test]
async fn cache_respects_vary() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "vary-site",
            "serverNames": ["vary.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
            "cacheEnabled": true,
            "cacheTtl": 60,
        }),
    )
    .await;

    let get = |lang: &'static str| {
        let client = client.clone();
        let base = h.base.clone();
        async move {
            client
                .get(format!("{base}/vary"))
                .header("host", "vary.local")
                .header("accept-language", lang)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap()
        }
    };

    assert_eq!(get("en").await, "lang=en");
    assert_eq!(get("en").await, "lang=en", "同变体应命中缓存");
    assert_eq!(get("de").await, "lang=de", "不同变体不能拿到 en 的缓存");
    assert_eq!(get("en").await, "lang=en", "切回 en 也不能拿到 de 的缓存");
}

/// Connection 点名的头属于逐跳头，不能被转发；X-Forwarded-For 由本进程写入。
#[tokio::test]
async fn forwarding_headers_are_sanitized() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "echo-site",
            "serverNames": ["echo.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let seen: Value = client
        .get(format!("{}/echo", h.base))
        .header("host", "echo.local")
        .header("connection", "X-Secret")
        .header("x-secret", "leak")
        .header("x-forwarded-for", "9.9.9.9")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert!(
        seen.get("x-secret").is_none(),
        "被 Connection 点名的头必须剥掉"
    );
    assert_eq!(
        seen["x-forwarded-for"], "127.0.0.1",
        "客户端自带的 XFF 不可信"
    );
    assert_eq!(seen["x-forwarded-host"], "echo.local");
}

/// 控制台路径：路径穿越与非绝对路径一律 400，且不影响已有设置。
#[tokio::test]
async fn console_path_rejects_traversal_and_relative() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    for bad in ["/../etc", "/a/../b", "panel", "/"] {
        let resp = client
            .put(format!("{}/api/settings", h.base))
            .bearer_auth(&token)
            .json(&json!({ "consolePath": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "`{bad}` 应被拒绝");
    }

    let settings: Value = client
        .get(format!("{}/api/settings", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["consolePath"], "/_console");
}
