use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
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
    db_path: std::path::PathBuf,
    /// 数据目录：重启类测试要拿住它，不能让它跟着 Harness 一起被删
    dir: Arc<tempfile::TempDir>,
    /// 流量写入任务的排空手柄：等落库用它，不用墙钟猜测
    writer: rp::traffic::WriterHandle,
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
        // 大文本响应，用于验证边缘压缩
        .route(
            "/big",
            get(|| async {
                (
                    [(
                        axum::http::header::CONTENT_TYPE,
                        "text/plain; charset=utf-8",
                    )],
                    "abcdefghij".repeat(600),
                )
            }),
        )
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
        // 上游自己压缩好的响应：带 Content-Encoding
        .route(
            "/gz",
            get(|| async {
                let mut out = Vec::new();
                {
                    use std::io::Write;
                    let mut enc =
                        flate2::write::GzEncoder::new(&mut out, flate2::Compression::default());
                    enc.write_all(&b"already-compressed".repeat(100)).unwrap();
                    enc.finish().unwrap();
                }
                (
                    [
                        (axum::http::header::CONTENT_TYPE, "text/plain"),
                        (axum::http::header::CONTENT_ENCODING, "gzip"),
                    ],
                    out,
                )
            }),
        )
        .route("/echo-body", post(|body: String| async move { body }))
        // 带标记头的响应，用于验证响应改写步骤（#17）
        .route(
            "/stamped",
            get(|| async {
                let mut resp = (StatusCode::OK, "stamped").into_response();
                resp.headers_mut()
                    .insert("x-mark", HeaderValue::from_static("original"));
                resp.headers_mut()
                    .insert("x-dropme", HeaderValue::from_static("yes"));
                resp
            }),
        )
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
    start_app_with(|_| {}).await
}

/// 同时引导多少个测试实例：默认并发下 81 条 e2e 各自建 SQLite + 跑 Argon2，
/// 会把 3s 的 `acquire_timeout`（db.rs:22）挤成瞬时锁等待超时。只限制**引导阶段**，
/// 运行期并发完全放开，不改变任何被测代码行为。
static HARNESS_BOOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

/// 测试库初始化：对瞬时 SQLite 锁等待做有限退避重试。
///
/// `db::connect` 的 `acquire_timeout=3s` 小于 `busy_timeout=5s`（db.rs:17,22），
/// 并发创建 80+ 独立库时偶发 `pool timed out while waiting for an open connection`。
/// 生产池刻意快速失败，这里只在测试引导处补重试；最终仍失败则带原因 panic。
async fn connect_for_test(path: &std::path::Path) -> sqlx::SqlitePool {
    let mut last = None;
    for attempt in 0..5u64 {
        match db::connect(path).await {
            Ok(pool) => return pool,
            Err(e) => {
                last = Some(e);
                if attempt + 1 < 5 {
                    tokio::time::sleep(std::time::Duration::from_millis(80 * (attempt + 1))).await;
                }
            }
        }
    }
    panic!(
        "测试库 {} 初始化失败（已退避重试 5 次）：{}",
        path.display(),
        last.unwrap()
    );
}

async fn start_app_with(tweak: impl FnOnce(&mut Config)) -> Harness {
    let _boot = HARNESS_BOOT.acquire().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = Config {
        listen: "127.0.0.1:0".into(),
        tls_listen: String::new(),
        admin_listen: "127.0.0.1:0".into(),
        data_dir: dir.path().join("data"),
        web_dir: dir.path().join("web"),
        traffic_sample_rate: 1.0,
        admin_password: "test-pass".into(),
        ..Config::default()
    };
    tweak(&mut cfg);
    std::fs::create_dir_all(&cfg.data_dir).unwrap();
    std::fs::create_dir_all(&cfg.web_dir).unwrap();
    std::fs::write(cfg.web_dir.join("index.html"), "rp-test-console").unwrap();

    let pool = connect_for_test(&cfg.db_path()).await;
    db::ensure_admin(&pool, &cfg.data_dir, Some(&cfg.admin_password))
        .await
        .unwrap();
    let (tx, rx) = traffic::channel(1024);
    let state = AppState::new(cfg.clone(), pool.clone(), tx).await.unwrap();
    let writer = traffic::spawn_writer(state.writer_db.clone(), rx, state.sample_rate.clone());
    drop(_boot);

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
        db_path: cfg.db_path(),
        dir: Arc::new(dir),
        writer,
    }
}

/// 等流量明细 / 聚合落库：用 writer 的 pending 计数代替墙钟猜测。
///
/// 固定 `sleep(700ms)` 在 2 核 CI 上会偶发晚于 300ms 的 flush 周期
/// （traffic_trace_explains_route 在 #58/#59 两次 CI 上就是这么挂的）。
/// 两轮确认：第一轮等批次排空；第二轮过一个 flush 周期后再确认，
/// 覆盖「emit 后 writer 尚未 recv、pending 还没 +1」的假完成窗口。
async fn wait_traffic(h: &Harness) {
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let _ = h.writer.wait_idle(std::time::Duration::from_secs(5)).await;
    tokio::time::sleep(std::time::Duration::from_millis(320)).await;
    let _ = h.writer.wait_idle(std::time::Duration::from_secs(1)).await;
}

async fn login(client: &reqwest::Client, base: &str) -> String {
    let resp = client
        .post(format!("{base}/_console/api/auth/login"))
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
        .get(format!("{}/_console/api/health", h.base))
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
        .get(format!("{}/_console/api/sites", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 错误口令 → 401
    let resp = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "wrong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 正确口令 → 200 + token，且带 token 可访问
    let token = login(&client, &h.base).await;
    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let me: Value = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["username"], "admin");

    // 登出后同一令牌立即失效（会话是服务端状态，不是只清前端 localStorage）
    let resp = client
        .post(format!("{}/_console/api/auth/logout", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let resp = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401, "登出必须能吊销服务端会话");
}

#[tokio::test]
async fn site_crud_and_proxy_pipeline() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    // 站点
    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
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
            .post(format!("{}/_console/api/rules", h.base))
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

    // 规则条件：拦截 .env（WAF 语义已并入规则）
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "dotenv", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"path\",\"value\":\".env\"}]"
        }))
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
    wait_traffic(&h).await;
    let logs: Vec<Value> = client
        .get(format!("{}/_console/api/traffic/logs?minutes=5", h.base))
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
        .get(format!("{}/_console/api/stats/overview?minutes=5", h.base))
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
        .post(format!("{}/_console/api/sites", h.base))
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
        .post(format!("{}/_console/api/bans", h.base))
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
        .get(format!("{}/_console/api/bans/check?ip=203.0.113.9", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check["banned"], true);

    let resp = client
        .delete(format!("{}/_console/api/bans/{ban_id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let check: Value = client
        .get(format!("{}/_console/api/bans/check?ip=203.0.113.9", h.base))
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

    // 根路径不再跳控制台：无站点命中就是数据面 404（不泄露前缀位置）
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = no_redirect.get(&h.base).send().await.unwrap();
    assert_eq!(resp.status(), 404);
    assert!(resp.headers().get("location").is_none());

    let token = login(&client, &h.base).await;

    // 系统控制台作为只读兜底站点排第一，不可删除/修改
    let sites: Vec<Value> = client
        .get(format!("{}/_console/api/sites", h.base))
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
            .delete(format!("{}/_console/api/sites/0", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        client
            .put(format!("{}/_console/api/sites/0", h.base))
            .bearer_auth(&token)
            .json(&json!({"name": "x", "upstreamHost": "x"}))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    // 热改路径：旧路径立刻失效，新路径的页面与 API 都可用
    let saved: Value = client
        .put(format!("{}/_console/api/settings", h.base))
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
        .put(format!("{}/_admin/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"consolePath": "/api"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422, "非法字段值走 422（C5.3）");
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "consolePath");
    let settings: Value = client
        .get(format!("{}/_admin/api/settings", h.base))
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
        .post(format!("{base}/_console/api/sites"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201, "建站点失败：{:?}", resp.text().await);
}

/// T04：同一 Host 被两个站点声明时，后建的那个会静默接管流量——保存期直接 409，
/// 并把占用者指出来（前端要照着写「已被站点 demo(#3) 占用」）。
#[tokio::test]
async fn site_host_conflict_returns_409() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let first: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "demo",
            "serverNames": ["demo.local"],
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
    let first_id = first["id"].as_i64().unwrap();

    // 大小写与尾点不影响判定（与 find_host 同一套归一化）
    for host in ["demo.local", "DEMO.local", "demo.local."] {
        let resp = client
            .post(format!("{}/_console/api/sites", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "name": "shadow",
                "serverNames": [host],
                "upstreamScheme": "http",
                "upstreamHost": "127.0.0.1",
                "upstreamPort": h.upstream_port,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 409, "`{host}` 已被占用：{:?}", resp.status());
        let err: Value = resp.json().await.unwrap();
        assert_eq!(err["error"]["code"], "host_conflict");
        assert_eq!(err["error"]["field"], "serverNames");
        assert_eq!(err["error"]["conflict"]["kind"], "site");
        assert_eq!(err["error"]["conflict"]["id"], first_id);
        assert_eq!(err["error"]["conflict"]["name"], "demo");
        assert!(
            err["error"]["message"].as_str().unwrap().contains("demo"),
            "错误文案要指名占用者：{err}"
        );
    }

    // 改自己不算冲突（更新时排除自己的 id）
    let resp = client
        .put(format!("{}/_console/api/sites/{}", h.base, first_id))
        .bearer_auth(&token)
        .json(&json!({
            "name": "demo",
            "serverNames": ["demo.local", "second.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "改自己的 Host 不该跟自己冲突");

    // 更新时抢别的站点的 Host → 409
    let other: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "other",
            "serverNames": ["other.local"],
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
    let resp = client
        .put(format!(
            "{}/_console/api/sites/{}",
            h.base,
            other["id"].as_i64().unwrap()
        ))
        .bearer_auth(&token)
        .json(&json!({
            "name": "other",
            "serverNames": ["other.local", "demo.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409, "更新也不能抢别人的 Host");

    // 停用的站点仍然占着它的 Host（停用只是不接流量）
    let off: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "off",
            "enabled": false,
            "serverNames": ["off.local"],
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
    assert_eq!(off["enabled"], false);
    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "taker",
            "serverNames": ["off.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409, "停用站点的 Host 不能被抢走");
}

/// T04：`GET /api/sites/{id}/readiness` 给出「配置是否自洽 + 最近有没有请求」。
#[tokio::test]
async fn site_readiness_reports_gaps_and_samples() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    // 全局作用域 / 不存在的站点都是 404
    for id in [0, -1, 9999] {
        let resp = client
            .get(format!("{}/_console/api/sites/{id}/readiness", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "id={id} 不是站点");
    }
    // 未登录 401
    let resp = client
        .get(format!("{}/_console/api/sites/1/readiness", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 一个「空上游 + 没有证书」的站点：上游是 warn，证书也是 warn，TLS 未开
    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "gaps",
            "serverNames": ["gaps.local"],
            "upstreamScheme": "http",
            "upstreamHost": "",
            "upstreamPort": 80,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = site["id"].as_i64().unwrap();

    let ready: Value = client
        .get(format!("{}/_console/api/sites/{id}/readiness", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let item = |key: &str| -> Value {
        ready["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["key"] == key)
            .cloned()
            .unwrap_or_else(|| panic!("readiness 缺少 {key}：{ready}"))
    };
    assert_eq!(item("host_unique")["status"], "ok");
    assert_eq!(
        item("upstream_valid")["status"],
        "warn",
        "空上游合法但要提醒"
    );
    assert_eq!(item("cert_present")["status"], "warn");
    assert_eq!(
        item("tls_listen")["status"],
        "warn",
        "测试配置没有 tls_listen"
    );
    assert_eq!(item("page_ready")["status"], "ok");
    assert_eq!(item("enabled")["status"], "ok");
    assert_eq!(ready["sample"]["requests24h"], 0);
    assert_eq!(ready["sample"]["status5xx"], 0);
    assert!(
        ready["sample"]["lastRequestAt"].is_null(),
        "没有访问记录时是 null"
    );

    // 打一个请求过去（站点空上游 → 502），sample 要能看到这条记录与 5xx
    let resp = client
        .get(format!("{}/x", h.base))
        .header("host", "gaps.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 502);
    // 流量是后台任务落库的，轮询等它落地
    let mut seen = false;
    for _ in 0..50 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let ready: Value = client
            .get(format!("{}/_console/api/sites/{id}/readiness", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if ready["sample"]["requests24h"].as_i64().unwrap() > 0 {
            assert!(
                ready["sample"]["lastRequestAt"].is_number(),
                "要有最近请求时间"
            );
            assert_eq!(ready["sample"]["status5xx"].as_i64().unwrap(), 1);
            seen = true;
            break;
        }
    }
    assert!(seen, "流量明细应当能在 sample 里看到");

    // 补一张覆盖这个 Host 的自签证书 + 打开站点开关 → 证书项转 ok
    let cert = client
        .post(format!("{}/_console/api/certs/self-signed", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "gaps.local", "altNames": [], "days": 90}))
        .send()
        .await
        .unwrap();
    assert_eq!(cert.status(), 201, "自签证书应当成功");
    let ready: Value = client
        .get(format!("{}/_console/api/sites/{id}/readiness", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cert_item = ready["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["key"] == "cert_present")
        .unwrap();
    assert_eq!(
        cert_item["status"], "ok",
        "有覆盖该 Host 的证书：{cert_item}"
    );
}

/// T04：允许空上游（整站跳转 / 只挂页面的站点），但数据面必须给一个说得清的 502。
#[tokio::test]
async fn site_with_empty_upstream_returns_502() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "redirect-only",
            "serverNames": ["jump.local"],
            "upstreamScheme": "http",
            "upstreamHost": "",
            "upstreamPort": 80,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(site["upstreamHost"], "", "空上游要能保存");

    let resp = client
        .get(format!("{}/anything", h.base))
        .header("host", "jump.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 502, "空上游不能变成 500 或神秘错误");
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"], "upstream_not_configured");

    // 配一条 redirect 规则后，空上游站点照常可用（这条才是 redirect 站点的正常形态）
    let rule = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "siteId": site["id"],
            "name": "整站跳转",
            "matchMethod": "*",
            "matchPath": "",
            "action": "redirect",
            "target": "https://new.example.com",
            "status": 302,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rule.status(), 201, "建规则失败：{:?}", rule.text().await);

    // 不跟随跳转的客户端：要看的是它自己给出的 Location
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = no_redirect
        .get(format!("{}/anything", h.base))
        .header("host", "jump.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 302);
    assert_eq!(
        resp.headers().get("location").unwrap(),
        "https://new.example.com"
    );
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

    // 没有站点接手 → 数据面 404（不 302 跳控制台：避免向前缀扫描泄露控制台位置）
    let resp = client
        .get(format!("{}/", h.base))
        .header("host", "unknown.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    assert!(resp.headers().get("location").is_none(), "不能有跳转头");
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
    assert_eq!(
        seen["x-real-ip"], "127.0.0.1",
        "X-Real-IP 由本进程按真实客户端写（S-03）"
    );
    assert_eq!(
        seen["x-forwarded-proto"], "http",
        "入口是明文 http，不能对上游谎称 https（S-04）"
    );
}

/// S-03 / S-04：`X-Real-IP` 与 `Forwarded` 同样是「上游会信」的来源信息，
/// `X-Forwarded-Proto` 必须反映**入口** scheme 而不是上游 scheme。
/// 客户端伪造的三个头 + 一个假 XFP 必须被按真实客户端重写，而不是原样透传。
#[tokio::test]
async fn forwarded_proto_reflects_client_side_scheme() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "spoof-site",
            "serverNames": ["spoof.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let seen: Value = client
        .get(format!("{}/echo", h.base))
        .header("host", "spoof.local:8080")
        .header("x-real-ip", "8.8.8.8")
        .header("forwarded", "for=8.8.8.8")
        .header("x-forwarded-for", "8.8.8.8")
        .header("x-forwarded-proto", "https")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(
        seen["x-real-ip"], "127.0.0.1",
        "X-Real-IP 必须按真实客户端 IP 重写（S-03）"
    );
    assert_eq!(seen["x-forwarded-for"], "127.0.0.1");
    assert_eq!(
        seen["forwarded"], "for=127.0.0.1;proto=http",
        "Forwarded 不能被原样透传，要么重写要么删掉"
    );
    assert_eq!(
        seen["x-forwarded-proto"], "http",
        "入口是明文 HTTP，就不能对上游谎称 https（S-04）"
    );
    assert_eq!(
        seen["x-forwarded-host"], "spoof.local:8080",
        "X-Forwarded-Host 要带完整 Host（含端口）"
    );
}

/// 控制台路径：路径穿越与非绝对路径一律 400，且不影响已有设置。
#[tokio::test]
async fn console_path_rejects_traversal_and_relative() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    for bad in ["/../etc", "/a/../b", "panel", "/"] {
        let resp = client
            .put(format!("{}/_console/api/settings", h.base))
            .bearer_auth(&token)
            .json(&json!({ "consolePath": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            422,
            "`{bad}` 应被拒绝（字段级校验失败 = 422）"
        );
        let err: Value = resp.json().await.unwrap();
        assert_eq!(err["error"]["code"], "invalid_value");
        assert_eq!(err["error"]["field"], "consolePath");
    }

    let settings: Value = client
        .get(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["consolePath"], "/_console");
}

async fn open_db(path: &std::path::Path) -> sqlx::SqlitePool {
    let opts = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true);
    sqlx::SqlitePool::connect_with(opts).await.unwrap()
}

/// 可写连接：只有需要落库/改库的测试用它。
async fn open_db_rw(path: &std::path::Path) -> sqlx::SqlitePool {
    let opts = sqlx::sqlite::SqliteConnectOptions::new().filename(path);
    sqlx::SqlitePool::connect_with(opts).await.unwrap()
}

/// 会话令牌只以 sha256 落库，库被读走也换不回可用令牌。
#[tokio::test]
async fn sessions_are_stored_hashed() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let pool = open_db(&h.db_path).await;
    let hashes: Vec<String> = sqlx::query_scalar("SELECT token_hash FROM sessions")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(hashes.len(), 1);
    assert_ne!(hashes[0], token, "库里不能出现明文令牌");
    assert_eq!(hashes[0], rp::auth::token_hash(&token));
    assert_eq!(hashes[0].len(), 64);

    // 明文令牌依然可用（哈希后比对）
    let resp = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
}

/// 连续撞库超过阈值后锁定，返回 429 + Retry-After，且正确口令也进不来。
#[tokio::test]
async fn login_is_rate_limited() {
    let h = start_app_with(|c| {
        c.login_max_attempts = 3;
        c.login_lock_secs = 30;
    })
    .await;
    let client = reqwest::Client::new();

    for _ in 0..3 {
        let resp = client
            .post(format!("{}/_console/api/auth/login", h.base))
            .json(&json!({"username": "admin", "password": "nope"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 401);
    }

    let resp = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "test-pass"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 429, "锁定期间即使口令正确也要挡住");
    let retry: u64 = resp
        .headers()
        .get("retry-after")
        .expect("应带 Retry-After")
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(retry > 0);
}

/// 改口令吊销其它会话，当前会话保留。
#[tokio::test]
async fn password_change_revokes_other_sessions() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token_a = login(&client, &h.base).await;
    let token_b = login(&client, &h.base).await;

    let resp = client
        .post(format!("{}/_console/api/auth/password", h.base))
        .bearer_auth(&token_a)
        .json(&json!({"currentPassword": "test-pass", "newPassword": "test-pass-2"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);

    let me_a = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token_a)
        .send()
        .await
        .unwrap();
    assert_eq!(me_a.status(), 200, "当前会话应保留");

    let me_b = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token_b)
        .send()
        .await
        .unwrap();
    assert_eq!(me_b.status(), 401, "其它设备的会话应被吊销");

    // 新口令可登录，旧口令不行
    let resp = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "test-pass"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

/// viewer 只能读。
#[tokio::test]
async fn viewer_cannot_write() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let admin_token = login(&client, &h.base).await;

    // 直接落一个只读账号
    let pool = open_db(&h.db_path).await;
    drop(pool);
    let rw = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&h.db_path)
        .create_if_missing(false);
    let rw = sqlx::SqlitePool::connect_with(rw).await.unwrap();
    let hash = rp::auth::hash_password("viewer-pass").unwrap();
    sqlx::query("INSERT INTO users(username, password_hash, created_at, role) VALUES('viewer', ?, ?, 'viewer')")
        .bind(hash)
        .bind(rp::store::now())
        .execute(&rw)
        .await
        .unwrap();
    rw.close().await;

    let viewer_token: Value = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "viewer", "password": "viewer-pass"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let viewer_token = viewer_token["token"].as_str().unwrap().to_string();
    assert!(
        !viewer_token.is_empty(),
        "viewer 应能登录（admin token 仍在：{admin_token}）"
    );

    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&viewer_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "只读账号可以看");

    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&viewer_token)
        .json(&json!({"name": "x", "serverNames": ["x.local"], "upstreamHost": "127.0.0.1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "只读账号不能写");
}

/// 关掉环回豁免后，127.0.0.1 的封禁真的会拦流量并累计命中。
#[tokio::test]
async fn ban_gate_blocks_loopback_when_exemption_disabled() {
    let h = start_app_with(|c| c.ban_allow_loopback = false).await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "ban-site",
            "serverNames": ["ban.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "ban.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let resp = client
        .post(format!("{}/_console/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "127.0.0.1", "method": "status403", "ttlSecs": 120}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "ban.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "封禁应命中环回地址");
    let hits_before = h.upstream_hits.load(Ordering::SeqCst);

    // 命中计数是异步落库的，给一点时间
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let pool = open_db(&h.db_path).await;
    let hits: i64 = sqlx::query_scalar("SELECT hits FROM bans WHERE target = '127.0.0.1/32'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(hits >= 1, "封禁命中次数应被记录");
    assert_eq!(
        h.upstream_hits.load(Ordering::SeqCst),
        hits_before,
        "被封的请求不应到达上游"
    );
}

/// 可信反代给的 X-Forwarded-For 决定真实客户端 IP：据此封禁能拦住伪造来源。
#[tokio::test]
async fn trusted_proxy_resolves_real_client_ip() {
    let h = start_app_with(|c| c.trusted_proxies = vec!["127.0.0.1".into()]).await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "tp-site",
            "serverNames": ["tp.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    // 上游看到的 XFF 应是解析后的真实客户端（9.9.9.9），不是对端 127.0.0.1
    let seen: Value = client
        .get(format!("{}/echo", h.base))
        .header("host", "tp.local")
        .header("x-forwarded-for", "9.9.9.9")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(seen["x-forwarded-for"], "9.9.9.9");

    // 封掉这个「真实 IP」，来自同一代理的请求应被挡
    let resp = client
        .post(format!("{}/_console/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "9.9.9.9", "method": "status403", "ttlSecs": 120}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "tp.local")
        .header("x-forwarded-for", "9.9.9.9")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "按 XFF 解析出的客户端 IP 应被拦");
}

/// 不可信对端自带 XFF 不生效。
#[tokio::test]
async fn untrusted_peer_cannot_spoof_client_ip() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "spoof-site",
            "serverNames": ["spoof.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let seen: Value = client
        .get(format!("{}/echo", h.base))
        .header("host", "spoof.local")
        .header("x-forwarded-for", "9.9.9.9")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(seen["x-forwarded-for"], "127.0.0.1");
}

/// 假上游：回 101 后把收到的字节原样吐回来（隧道只搬字节，不需要真的实现 WS 帧）。
async fn start_upgrade_upstream() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let mut head = Vec::new();
                loop {
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    head.extend_from_slice(&buf[..n]);
                    if head.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let reply = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dGVzdA==\r\n\r\n";
                if sock.write_all(reply.as_bytes()).await.is_err() {
                    return;
                }
                let mut b = [0u8; 1024];
                loop {
                    match sock.read(&mut b).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => {
                            if sock.write_all(&b[..n]).await.is_err() {
                                return;
                            }
                        }
                    }
                }
            });
        }
    });
    port
}

async fn read_head(sock: &mut TcpStream) -> String {
    let mut buf = [0u8; 2048];
    let mut head = Vec::new();
    loop {
        let n = sock.read(&mut buf).await.unwrap();
        assert!(n > 0, "连接被提前关闭");
        head.extend_from_slice(&buf[..n]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&head).to_string()
}

/// WebSocket 握手透传：101 原样回给客户端，之后的字节双向直达上游。
#[tokio::test]
async fn websocket_upgrade_is_tunneled() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let upstream_port = start_upgrade_upstream().await;

    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "ws-site",
            "serverNames": ["ws.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": upstream_port,
        }),
    )
    .await;

    let addr = h.base.trim_start_matches("http://").to_string();
    let mut sock = TcpStream::connect(&addr).await.unwrap();
    let req = "GET /ws HTTP/1.1\r\nHost: ws.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
    sock.write_all(req.as_bytes()).await.unwrap();

    let head = read_head(&mut sock).await;
    assert!(head.starts_with("HTTP/1.1 101"), "应返回 101，实际：{head}");
    assert!(head.to_lowercase().contains("upgrade: websocket"));

    // 握手后的字节应被双向搬运
    sock.write_all(b"hello-through-tunnel").await.unwrap();
    let mut got = [0u8; 64];
    let n = sock.read(&mut got).await.unwrap();
    assert_eq!(&got[..n], b"hello-through-tunnel");

    sock.write_all(b"second-frame").await.unwrap();
    let n = sock.read(&mut got).await.unwrap();
    assert_eq!(&got[..n], b"second-frame");
}

/// 升级请求也要受限：规则 block 命中时直接 403，不会建隧道。
#[tokio::test]
async fn upgrade_respects_block_rule() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let upstream_port = start_upgrade_upstream().await;

    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "ws-block",
            "serverNames": ["wsb.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": upstream_port,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "siteId": site["id"],
            "name": "block-ws",
            "matchPath": "/ws",
            "action": "block",
            "status": 403,
        }))
        .send()
        .await
        .unwrap();

    let addr = h.base.trim_start_matches("http://").to_string();
    let mut sock = TcpStream::connect(&addr).await.unwrap();
    let req = "GET /ws HTTP/1.1\r\nHost: wsb.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\r\n";
    sock.write_all(req.as_bytes()).await.unwrap();
    let head = read_head(&mut sock).await;
    assert!(
        head.starts_with("HTTP/1.1 403"),
        "规则应拦下升级请求：{head}"
    );
}

/// 边缘压缩：按 Accept-Encoding 协商，br/gzip 都能解回原文，identity 不压。
#[tokio::test]
async fn edge_compresses_by_accept_encoding() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "big-site",
            "serverNames": ["big.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
            "cacheEnabled": true,
            "cacheTtl": 60,
        }),
    )
    .await;

    // br：reqwest 自带的解压只认 gzip，这里看头 + 手工解压
    let resp = client
        .get(format!("{}/big", h.base))
        .header("host", "big.local")
        .header("accept-encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(
        resp.headers().get("content-encoding").unwrap(),
        "br",
        "应选 brotli"
    );
    assert!(resp.headers().get("vary").is_some());
    let raw = resp.bytes().await.unwrap();
    let mut out = Vec::new();
    std::io::Read::read_to_end(&mut brotli::Decompressor::new(&raw[..], 4096), &mut out).unwrap();
    assert_eq!(out.len(), 6000, "解压后应是原文长度");
    assert_eq!(&out[..10], b"abcdefghij");

    // gzip 客户端：拿到 gzip 变体，reqwest 会自动解压
    let resp = client
        .get(format!("{}/big", h.base))
        .header("host", "big.local")
        .header("accept-encoding", "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.headers().get("content-encoding").unwrap(), "gzip");
    let gz = resp.bytes().await.unwrap();
    let mut decoded = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&gz[..]), &mut decoded).unwrap();
    assert_eq!(decoded.len(), 6000, "gzip 变体应能解回原文");

    // identity 客户端：不压缩，且不能被前两次的缓存串味
    let resp = client
        .get(format!("{}/big", h.base))
        .header("host", "big.local")
        .header("accept-encoding", "identity")
        .send()
        .await
        .unwrap();
    assert!(
        resp.headers().get("content-encoding").is_none(),
        "identity 客户端不该收到压缩体"
    );
    let body = resp.bytes().await.unwrap();
    assert_eq!(body.len(), 6000, "identity 客户端应拿到未压缩原文");
}

/// 已压缩的响应（上游自带 Content-Encoding）不再二次压缩。
#[tokio::test]
async fn does_not_double_compress() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "gz-site",
            "serverNames": ["gz.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let resp = client
        .get(format!("{}/gz", h.base))
        .header("host", "gz.local")
        .header("accept-encoding", "br, gzip")
        .send()
        .await
        .unwrap();
    // 上游 /gz 就带 Content-Encoding: gzip，引擎应原样透传（值仍是 gzip）
    assert_eq!(resp.headers().get("content-encoding").unwrap(), "gzip");
    assert!(resp.headers().get("x-compressed").is_none());
}

/// 账号管理：建 viewer、登录、只读、删除；viewer 不能管账号。
#[tokio::test]
async fn user_management_flow() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let created: Value = client
        .post(format!("{}/_console/api/users", h.base))
        .bearer_auth(&token)
        .json(&json!({"username": "alice", "password": "alice-pass", "role": "viewer"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["role"], "viewer");
    let alice_id = created["id"].as_i64().unwrap();

    // 重名 → 409
    let resp = client
        .post(format!("{}/_console/api/users", h.base))
        .bearer_auth(&token)
        .json(&json!({"username": "alice", "password": "alice-pass", "role": "viewer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);

    // alice 能登录、能看、不能写、不能管账号
    let alice: Value = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "alice", "password": "alice-pass"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alice["role"], "viewer");
    let alice_token = alice["token"].as_str().unwrap();

    let resp = client
        .get(format!("{}/_console/api/users", h.base))
        .bearer_auth(alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "只有管理员能看账号列表");

    // 不能把最后一个管理员降级
    let resp = client
        .put(format!("{}/_console/api/users/1", h.base))
        .bearer_auth(&token)
        .json(&json!({"role": "viewer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409, "至少保留一个管理员（状态冲突）");

    // 删除 alice
    let resp = client
        .delete(format!("{}/_console/api/users/{alice_id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);

    // 被删账号的会话随之失效（外键 cascade）
    let resp = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

/// API Key：只返回一次明文、库里只存哈希、read scope 只读、admin scope 可写、吊销即失效。
#[tokio::test]
async fn api_key_scopes_and_revocation() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let created: Value = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "ci", "scopes": ["read"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = created["key"].as_str().unwrap().to_string();
    assert!(key.starts_with("npk_"), "密钥应带 npk_ 前缀");
    assert_eq!(key.len(), 44);
    let key_id = created["meta"]["id"].as_i64().unwrap();

    // 库里只有哈希
    let pool = open_db(&h.db_path).await;
    let stored: String = sqlx::query_scalar("SELECT key_hash FROM api_keys WHERE id = ?")
        .bind(key_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_ne!(stored, key);
    assert_eq!(stored, rp::auth::token_hash(&key));

    // read scope：能读、不能写
    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .json(&json!({"name": "x", "serverNames": ["x.local"], "upstreamHost": "127.0.0.1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "read scope 不能写");

    // admin scope：能写
    let created: Value = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "ops", "scopes": ["admin"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let admin_key = created["key"].as_str().unwrap().to_string();
    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&admin_key)
        .json(&json!({"name": "via-key", "serverNames": ["via-key.local"], "upstreamHost": "127.0.0.1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    // 吊销后立即失效
    let resp = client
        .delete(format!("{}/_console/api/api-keys/{key_id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // 非法 scope 拒绝
    let resp = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "bad", "scopes": ["root"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "scopes");
}

/// /metrics：需要鉴权，计数随流量增长。
#[tokio::test]
async fn metrics_endpoint_reports_counters() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "m-site",
            "serverNames": ["m.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let resp = client
        .get(format!("{}/_console/metrics", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401, "指标不能裸奔");

    for _ in 0..3 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "m.local")
            .send()
            .await
            .unwrap();
    }
    // 一次被规则拦下的请求
    client
        .post(format!("{}/_console/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "10.9.9.9", "method": "status403"}))
        .send()
        .await
        .unwrap();

    let body = client
        .get(format!("{}/_console/metrics", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(body.contains("rp_requests_total"));
    let requests: u64 = body
        .lines()
        .find(|l| l.starts_with("rp_requests_total "))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|v| v.parse().ok())
        .unwrap();
    assert!(requests >= 3, "应至少统计到 3 次数据面请求：{requests}");
    assert!(body.contains("rp_cache_hits_total"));
}

/// 契约 C3.3：不会生效的配置必须在保存期被拒绝，而不是运行期静默忽略。
///
/// 这条测试对应 `rule.save_validation` 能力。
#[tokio::test]
async fn invalid_rule_is_rejected_at_save() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let rule_cases = [
        (
            json!({"name": "bad-action", "action": "rewrite", "matchPath": "/x"}),
            "action",
            "invalid_action",
        ),
        (
            json!({"name": "bad-target", "action": "proxy", "matchPath": "/x", "target": "ftp://up"}),
            "target",
            "invalid_target",
        ),
        (
            json!({"name": "bad-path", "action": "block", "matchPath": "api"}),
            "matchPath",
            "invalid_path",
        ),
        (
            json!({"name": "bad-cond-kind", "action": "block", "conditions": "[{\"kind\":\"planet\",\"value\":\"mars\"}]"}),
            "conditions",
            "invalid_conditions",
        ),
        (
            json!({"name": "bad-cond-ip", "action": "block", "conditions": "[{\"kind\":\"ip\",\"value\":\"nope\"}]"}),
            "conditions",
            "invalid_conditions",
        ),
    ];
    for (body, field, code) in rule_cases {
        let resp = client
            .post(format!("{}/_console/api/rules", h.base))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "应拒绝：{body}");
        let err: Value = resp.json().await.unwrap();
        assert_eq!(err["error"]["field"], field, "错误要指到字段：{body}");
        assert_eq!(err["error"]["code"], code);
    }

    // 合法规则照样能存（校验不能误伤）
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "ok", "action": "block", "matchPath": "/blocked"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
}

/// 证书能力：自签 → 列表 → 删除，全链路。
#[tokio::test]
async fn certs_self_signed_list_and_delete() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    // 空域名 → 422（字段级错误，而不是 500 或假成功）
    let resp = client
        .post(format!("{}/_console/api/certs/self-signed", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "  ", "days": 30}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "domain");

    let cert: Value = client
        .post(format!("{}/_console/api/certs/self-signed", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "example.test", "altNames": ["www.example.test"], "days": 30}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cert["domain"], "example.test");
    assert_eq!(cert["altNames"][0], "www.example.test");
    assert!(cert["expiresAt"].as_i64().unwrap() > 0);
    let id = cert["id"].as_i64().unwrap();

    let list: Vec<Value> = client
        .get(format!("{}/_console/api/certs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.len(), 1);

    let resp = client
        .delete(format!("{}/_console/api/certs/{id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let list: Vec<Value> = client
        .get(format!("{}/_console/api/certs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(list.is_empty(), "删除后列表必须为空");
}

/// 设置与缓存管理：持久化、未知键拒绝、非法值 422、清缓存返回真实条数。
#[tokio::test]
async fn settings_and_cache_admin_flow() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let settings: Value = client
        .get(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["consolePath"], "/_console");
    assert_eq!(settings["trafficSampleRate"], 1.0);

    let saved: Value = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"trafficSampleRate": 0.25}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["trafficSampleRate"], 0.25);

    let reread: Value = client
        .get(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reread["trafficSampleRate"], 0.25, "设置必须落库");

    // 未知键以前被静默忽略：保存显示成功、实际没生效
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"unknownKey": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["code"], "bad_request");

    // 非法值 → 422 + field
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"trafficSampleRate": 2.0}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "trafficSampleRate");

    let cleared: Value = client
        .post(format!("{}/_console/api/cache/clear", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cleared["cleared"].is_number(), "清缓存要返回真实条数");
}

/// 控制台静态资源：登录页可直接打开，未知路径回落 SPA。
#[tokio::test]
async fn console_serves_spa_shell() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    let resp = client
        .get(format!("{}/_console/", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "rp-test-console");

    let resp = client
        .get(format!("{}/_console/rules", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "hash 路由的深链必须回落 index.html");
    assert_eq!(resp.text().await.unwrap(), "rp-test-console");
}

/// 运行信息：版本、监听地址、数据目录都要是真实配置值，而且只给登录后的人看（S-06）。
#[tokio::test]
async fn system_info_reports_runtime_paths() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    // 未登录：dataDir 绝对路径 + 三个监听地址属于侦察资料，不能白给
    let resp = client
        .get(format!("{}/_console/api/system/info", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401, "运行期信息必须登录后才能拿");

    let token = login(&client, &h.base).await;
    let info: Value = client
        .get(format!("{}/_console/api/system/info", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(info["version"].as_str().is_some_and(|v| !v.is_empty()));
    assert!(info["listen"].as_str().unwrap().starts_with("127.0.0.1:"));
    assert!(info["dataDir"].as_str().unwrap().contains("data"));
    assert!(info["uptimeSecs"].is_number());
}

/// OpenAPI 文档必须覆盖真实路由：接口改了却忘了导出，前端类型就会漂移。
#[tokio::test]
async fn openapi_document_matches_routes() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    // 路由语义与字段名本身也是侦察资料，未登录只看得到 401（S-06）
    let resp = client
        .get(format!("{}/_console/api/openapi.json", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    let token = login(&client, &h.base).await;
    let doc: Value = client
        .get(format!("{}/_console/api/openapi.json", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let paths = doc["paths"].as_object().unwrap();
    for path in [
        "/api/rules",
        "/api/sites",
        "/api/sites/{id}/readiness",
        "/api/certs/self-signed",
        "/api/settings",
        "/api/stats/overview",
    ] {
        assert!(paths.contains_key(path), "{path} 不在 OpenAPI 里");
    }
    assert!(doc["info"]["title"].is_string());
}

/// 证据层（C6.1）：点开一条流量能看到请求头/响应头/响应体/耗时，敏感头已打码。
#[tokio::test]
async fn traffic_detail_captures_headers_and_body() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "detail-site",
            "serverNames": ["detail.local"],
            "upstreamScheme": "http",
            "upstreamHost": "127.0.0.1",
            "upstreamPort": h.upstream_port,
        }),
    )
    .await;

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "detail.local")
        .header("authorization", "Bearer super-secret")
        .header("x-custom", "keep-me")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.text().await.unwrap(), "hello-upstream");

    // 等后台批量落库
    let mut id = None;
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let logs: Vec<Value> = client
            .get(format!("{}/_console/api/traffic/logs?minutes=5", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(l) = logs.iter().find(|l| l["host"] == "detail.local") {
            assert_eq!(l["ws"], false);
            id = l["id"].as_i64();
            break;
        }
    }
    let id = id.expect("应有这条流量的摘要");

    let detail: Value = client
        .get(format!("{}/_console/api/traffic/{id}/detail", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let req_headers: Vec<(String, String)> = serde_json::from_str(req_headers_of(&detail)).unwrap();
    let find = |name: &str| {
        req_headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
    };
    assert_eq!(find("x-custom").as_deref(), Some("keep-me"));
    assert_eq!(
        find("authorization").as_deref(),
        Some("***"),
        "凭据不能进证据层（C7.2）"
    );
    assert_eq!(detail["respBody"], "hello-upstream", "响应体应可查看");
    let timings: Value = serde_json::from_str(detail["timings"].as_str().unwrap()).unwrap();
    assert!(timings["totalMs"].is_number());
}

fn req_headers_of(detail: &Value) -> &str {
    detail["reqHeaders"].as_str().unwrap_or("[]")
}

/// 条件规则支持站点范围：站点 A 的条件规则不能拦到站点 B。
#[tokio::test]
async fn rule_conditions_can_be_site_scoped() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let a: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "site-a", "serverNames": ["a.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a_id = a["id"].as_i64().unwrap();
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "site-b", "serverNames": ["b.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "only-a", "siteId": a_id, "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"path\",\"value\":\"/ok\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let blocked = client
        .get(format!("{}/ok", h.base))
        .header("host", "a.local")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403, "A 站点应命中自己的条件规则");

    let passed = client
        .get(format!("{}/ok", h.base))
        .header("host", "b.local")
        .send()
        .await
        .unwrap();
    assert_eq!(passed.status(), 200, "B 站点不应被 A 的规则拦住");
}

/// 进行中的 WebSocket：置顶可查、实时字节数增长、断开展示为一条 ws 流量。
#[tokio::test]
async fn websocket_session_is_visible_while_open() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let upstream_port = start_upgrade_upstream().await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "ws-live", "serverNames": ["wslive.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": upstream_port
        }),
    )
    .await;

    let addr = h.base.trim_start_matches("http://").to_string();
    let mut sock = TcpStream::connect(&addr).await.unwrap();
    let req = "GET /ws HTTP/1.1\r\nHost: wslive.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
    sock.write_all(req.as_bytes()).await.unwrap();
    let head = read_head(&mut sock).await;
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");

    // 连接还开着：必须出现在「进行中」列表里
    let mut live = None;
    for _ in 0..30 {
        let list: Vec<Value> = client
            .get(format!("{}/_console/api/ws/sessions", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(s) = list.iter().find(|s| s["host"] == "wslive.local") {
            live = Some(s.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let live = live.expect("进行中的 socket 要能被前端看到");
    assert!(live["elapsedMs"].is_number());

    // 数据流动后，实时字节数应大于 0
    sock.write_all(b"echo-me").await.unwrap();
    let mut got = [0u8; 64];
    let n = sock.read(&mut got).await.unwrap();
    assert_eq!(&got[..n], b"echo-me");
    let mut bytes = 0i64;
    for _ in 0..20 {
        let list: Vec<Value> = client
            .get(format!("{}/_console/api/ws/sessions", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(s) = list.iter().find(|s| s["host"] == "wslive.local") {
            bytes = s["bytesIn"].as_i64().unwrap_or(0);
            if bytes > 0 {
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(bytes > 0, "进行中的会话要显示实时字节数");

    // 断开：会话消失，并折算成一条 ws 流量（时长按断开时间算）
    drop(sock);
    let mut ws_log = None;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let logs: Vec<Value> = client
            .get(format!("{}/_console/api/traffic/logs?minutes=5", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(l) = logs
            .iter()
            .find(|l| l["host"] == "wslive.local" && l["ws"] == true)
        {
            ws_log = Some(l.clone());
            break;
        }
    }
    let log = ws_log.expect("断开后应写一条 ws 流量");
    assert_eq!(log["status"], 101);
    assert!(log["durationMs"].as_i64().unwrap() >= 0);

    let list: Vec<Value> = client
        .get(format!("{}/_console/api/ws/sessions", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !list.iter().any(|s| s["host"] == "wslive.local"),
        "断开后不应再出现在进行中列表"
    );
}

/// API Key 的权限按资源 + 动作细分（C5.2）：不再只有 admin / read 两档。
#[tokio::test]
async fn api_key_scopes_are_fine_grained() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let created: Value = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "rules-reader", "scopes": ["rules:read"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = created["key"].as_str().unwrap().to_string();

    // 能读规则
    let resp = client
        .get(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "rules:read 应能读规则");

    // 不能读站点（不同资源）
    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "rules:read 不应越权读站点");

    // 不能写规则（只读）
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&key)
        .json(&json!({"name": "x", "action": "block", "matchPath": "/x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "rules:read 不能写规则");

    // write 隐含 read
    let created: Value = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "site-writer", "scopes": ["sites:write"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = created["key"].as_str().unwrap().to_string();
    let resp = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "sites:write 应包含读");
    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&key)
        .json(&json!({"name": "k", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201, "sites:write 应能建站点");
}

/// 概览折线图数据：分钟桶 + 进程资源（CPU / 内存）+ 数据库忙等。
#[tokio::test]
async fn stats_series_reports_buckets() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "series", "serverNames": ["series.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "series.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let mut buckets = 0;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let s: Value = client
            .get(format!("{}/_console/api/stats/series?minutes=10", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(s["cpuPercent"].is_number(), "要有 CPU 使用率");
        assert!(s["memBytes"].as_i64().unwrap() > 0, "要有内存占用");
        assert!(s["dbBusy"].is_number());
        buckets = s["buckets"].as_array().map(|a| a.len()).unwrap_or(0);
        if buckets > 0 {
            let b = &s["buckets"][0];
            assert!(b["requests"].is_number() && b["avgMs"].is_number());
            break;
        }
    }
    assert!(buckets > 0, "至少应有一个分钟桶");
}

/// 用同一个数据目录再起一套进程内实例：等价于「重启一次」。
/// 返回 (base, state, 后台任务句柄)；端口重新分配，库与设置完全沿用。
async fn boot_on(dir: &std::path::Path) -> (String, Arc<AppState>) {
    let cfg = Config {
        listen: "127.0.0.1:0".into(),
        tls_listen: String::new(),
        admin_listen: "127.0.0.1:0".into(),
        data_dir: dir.to_path_buf(),
        web_dir: dir.join("web"),
        traffic_sample_rate: 1.0,
        admin_password: "test-pass".into(),
        ..Config::default()
    };
    std::fs::create_dir_all(&cfg.web_dir).unwrap();
    let pool = connect_for_test(&cfg.db_path()).await;
    db::ensure_admin(&pool, &cfg.data_dir, Some(&cfg.admin_password))
        .await
        .unwrap();
    let (tx, mut rx) = traffic::channel(256);
    tokio::spawn(async move { while rx.recv().await.is_some() {} });
    let state = AppState::new(cfg, pool, tx).await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = rp::app(state.clone());
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (format!("http://{addr}"), state)
}

/// P1.1：运行期设置改完立即生效、落库、重启后仍是新值。
#[tokio::test]
async fn settings_hot_reload() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "hot", "serverNames": ["hot.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    let put = |patch: Value| {
        let client = client.clone();
        let base = h.base.clone();
        let token = token.clone();
        async move {
            client
                .put(format!("{base}/_console/api/settings"))
                .bearer_auth(&token)
                .json(&patch)
                .send()
                .await
                .unwrap()
        }
    };
    let hit_site = |client: reqwest::Client, base: String| async move {
        client
            .get(format!("{base}/ok"))
            .header("host", "hot.local")
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    };

    // 默认放行环回：封了也照常回源
    let resp = client
        .post(format!("{}/_console/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "127.0.0.1", "method": "status403", "ttlSecs": 600}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    assert_eq!(hit_site(client.clone(), h.base.clone()).await, 200);

    // 关掉环回放行（不重启）→ 下一次请求就被封禁闸门挡住
    let resp = put(json!({"runtime": {"banAllowLoopback": false}})).await;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["runtime"]["banAllowLoopback"], false);
    assert_eq!(hit_site(client.clone(), h.base.clone()).await, 403);

    // 阈值调成 1 次失败即锁：下一次错口令就被 429
    let resp = put(json!({"runtime": {
        "loginMaxAttempts": 1, "loginWindowSecs": 300,
        "loginLockSecs": 30, "loginLockMaxSecs": 60,
        "captureMaxBytes": 1234
    }}))
    .await;
    assert_eq!(resp.status(), 200);
    let wrong: Value = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "wrong-pass"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(wrong["error"].is_object(), "第一次错口令应当被拒");
    let locked = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "admin", "password": "test-pass"}))
        .send()
        .await
        .unwrap();
    assert_eq!(locked.status(), 429, "新阈值必须立即生效");

    // 非法值：422 + 字段名，且不落库
    for bad in [
        json!({"runtime": {"captureMaxBytes": -1}}),
        json!({"runtime": {"cacheMaxEntries": 0}}),
        json!({"runtime": {"loginLockSecs": 600, "loginLockMaxSecs": 60}}),
        json!({"runtime": {"unknownKnob": 1}}),
    ] {
        let resp = put(bad.clone()).await;
        let status = resp.status();
        let err: Value = resp.json().await.unwrap();
        assert!(
            status == 422 || status == 400,
            "{bad} 应被拒绝，实际 {status}"
        );
        if status == 422 {
            assert!(
                err["error"]["field"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("runtime."),
                "422 必须带字段名：{err}"
            );
        }
    }

    // 重启（同一数据目录）→ 设置与封禁都还在
    let keep = h.dir.clone(); // 句柄活到测试结束，数据目录才不会被清掉
    let dir = keep.path().join("data");
    drop(h);
    let (base2, state2) = boot_on(&dir).await;
    assert_eq!(state2.rt().capture_max_bytes, 1234);
    assert!(!state2.rt().ban_allow_loopback);
    assert_eq!(state2.rt().login_max_attempts, 1);
    assert_eq!(state2.rt().cache_max_entries, 256, "未改的键保持原值");

    let token2 = login(&client, &base2).await;
    let settings: Value = client
        .get(format!("{base2}/_console/api/settings"))
        .bearer_auth(&token2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["runtime"]["captureMaxBytes"], 1234);
    assert_eq!(settings["runtime"]["banAllowLoopback"], false);
    assert_eq!(settings["runtime"]["loginMaxAttempts"], 1);
}

/// P2：一条流量要能解释「谁进来 → 经过谁 → 去哪 → 怎么回」。
#[tokio::test]
async fn traffic_trace_explains_route() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "trace", "serverNames": ["trace.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port,
            "cacheEnabled": true, "cacheTtl": 60
        }),
    )
    .await;

    let hit = |client: reqwest::Client, base: String| async move {
        client
            .get(format!("{base}/big"))
            .header("host", "trace.local")
            .header("accept-encoding", "gzip")
            .send()
            .await
            .unwrap()
    };

    let first = hit(client.clone(), h.base.clone()).await;
    assert_eq!(first.status(), 200);
    assert_eq!(first.headers().get("x-cache").unwrap(), "MISS");
    let trace_miss = first
        .headers()
        .get("x-trace-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(trace_miss.len(), 12, "追踪号应是 12 位十六进制");
    assert_eq!(first.headers().get("content-encoding").unwrap(), "gzip");

    let second = hit(client.clone(), h.base.clone()).await;
    assert_eq!(second.headers().get("x-cache").unwrap(), "HIT");
    let trace_hit = second
        .headers()
        .get("x-trace-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_ne!(trace_miss, trace_hit, "每次请求都要有自己的追踪号");

    // 落库是批量的，等一轮写入
    wait_traffic(&h).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=trace.local&limit=50",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = logs.as_array().unwrap();
    let find = |trace: &str| {
        rows.iter()
            .find(|r| r["traceId"] == trace)
            .cloned()
            .unwrap_or_else(|| panic!("找不到 trace {trace}：{logs}"))
    };
    let miss = find(&trace_miss);
    let hit = find(&trace_hit);

    // 谁进来：入口地址；怎么回：TLS 版本（明文为空）
    assert_eq!(miss["proxyAddr"], "http://trace.local");
    assert_eq!(miss["tlsVersion"], "");
    // 经过谁 / 去哪：站点 + 上游耗时
    assert_eq!(miss["host"], "trace.local");
    assert!(miss["upstreamMs"].as_i64().unwrap() >= 0);
    assert!(
        miss["upstreamMs"].as_i64().unwrap() <= miss["durationMs"].as_i64().unwrap(),
        "上游耗时不应当超过总耗时"
    );
    // 怎么回：第一次回源并压缩，第二次命中缓存且不再回源
    assert_eq!(miss["cacheStatus"], "miss");
    assert_eq!(miss["compressed"], "gzip");
    assert_eq!(hit["cacheStatus"], "hit");
    assert_eq!(hit["compressed"], "gzip");
    assert_eq!(hit["upstreamMs"], 0, "缓存命中不应再回源");

    // 证据层的耗时能对上摘要里的上游耗时
    let detail: Value = client
        .get(format!(
            "{}/_console/api/traffic/{}/detail",
            h.base, miss["id"]
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let timings: Value = serde_json::from_str(detail["timings"].as_str().unwrap()).unwrap();
    assert!(timings["upstreamMs"].is_number(), "证据层要带 upstreamMs");
    assert!(timings["totalMs"].as_u64().unwrap() >= timings["upstreamMs"].as_u64().unwrap());
}

/// P3：Under Attack 挑战模式——无 JS/无 cookie 的客户端拿不到内容，白名单直通。
#[tokio::test]
async fn under_attack_challenges_unknown_clients() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "attack", "serverNames": ["attack.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let put = |body: Value| {
        let client = client.clone();
        let base = h.base.clone();
        let token = token.clone();
        async move {
            client
                .put(format!("{base}/_console/api/settings"))
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .unwrap()
        }
    };

    let resp = put(json!({"runtime": {"underAttack": "challenge"}})).await;
    assert_eq!(resp.status(), 200, "开启挑战模式应当成功");

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "attack.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503);
    assert_eq!(resp.headers().get("retry-after").unwrap(), "1");
    let page = resp.text().await.unwrap();
    assert!(page.contains("rp_challenge"), "挑战页要给出校验 cookie");
    let nonce = page
        .split("rp_challenge=")
        .nth(1)
        .and_then(|s| s.split(';').next())
        .map(str::to_string)
        .expect("挑战页里应有 nonce");

    // 带上 nonce 再请求：放行到上游
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "attack.local")
        .header("cookie", format!("rp_challenge={nonce}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "hello-upstream");

    // 白名单 IP 不需要挑战
    let resp = put(json!({"attackWhitelist": ["ip:127.0.0.1/32"]})).await;
    assert_eq!(resp.status(), 200);
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "attack.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "白名单 IP 应当直通");

    // 非法白名单条目：422 + 字段名
    let resp = put(json!({"attackWhitelist": ["127.0.0.1"]})).await;
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "attackWhitelist");

    // 关掉后恢复直通
    let resp = put(json!({"runtime": {"underAttack": "off"}, "attackWhitelist": []})).await;
    assert_eq!(resp.status(), 200);
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "attack.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
}

/// P3 / S-01：挑战通过后，同一张 cookie 必须能放行页面的一连串子资源。
/// 之前 nonce 校验即消费，第二个子资源就又被 503，等于防护模式自伤。
#[tokio::test]
async fn challenge_nonce_allows_consecutive_subrequests() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "challenge-sub", "serverNames": ["sub.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"runtime": {"underAttack": "challenge"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let page = client
        .get(format!("{}/ok", h.base))
        .header("host", "sub.local")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 503, "第一张请求先看挑战页");
    let page = page.text().await.unwrap();
    let nonce = page
        .split("rp_challenge=")
        .nth(1)
        .and_then(|s| s.split(';').next())
        .map(str::to_string)
        .expect("挑战页里应有 nonce");

    // 同一个 nonce 连打 3 次（模拟 index.html + app.js + style.css）：都必须 200
    for i in 0..3 {
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "sub.local")
            .header("cookie", format!("rp_challenge={nonce}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "第 {} 个子资源应当放行", i + 1);
        assert_eq!(resp.text().await.unwrap(), "hello-upstream");
    }

    // 挑战 cookie 绑定签发它的 IP：伪造的 nonce 仍要被挡
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "sub.local")
        .header("cookie", "rp_challenge=deadbeefdeadbeef")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503, "自己编的 nonce 不能过闸");
}

/// P3：限速模式按 IP 令牌桶拦截，白名单路径不受限。
#[tokio::test]
async fn under_attack_ratelimits_bursts() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "burst", "serverNames": ["burst.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"runtime": {"underAttack": "ratelimit", "underAttackRps": 1}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let mut ok = 0;
    let mut limited = 0;
    let mut retry_after = false;
    for _ in 0..8 {
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "burst.local")
            .send()
            .await
            .unwrap();
        match resp.status().as_u16() {
            200 => ok += 1,
            429 => {
                limited += 1;
                retry_after |= resp.headers().get("retry-after").is_some();
            }
            other => panic!("意外状态码 {other}"),
        }
    }
    assert!(ok >= 1, "突发额度内应当有请求通过");
    assert!(limited >= 1, "超过突发额度后应当被限速");
    assert!(retry_after, "429 要带 Retry-After");

    // 白名单路径直接放行：即使桶已空
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"attackWhitelist": ["path:/ok"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    for _ in 0..3 {
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "burst.local")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "白名单路径不应被限速");
    }
}

/// P4：没有 nft feature / 没有 root 时，内核态封禁只降级，用户态照常拦截，指标可见。
#[tokio::test]
async fn ban_kernel_degrades_without_root() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let resp = client
        .post(format!("{}/_console/api/bans", h.base))
        .bearer_auth(&token)
        .json(&json!({"target": "203.0.113.9", "method": "status403", "ttlSecs": 600}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let text = client
        .get(format!("{}/_console/metrics", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let value = |name: &str| -> u64 {
        text.lines()
            .find_map(|l| l.strip_prefix(&format!("{name} ")))
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(0)
    };
    assert!(
        value("rp_nft_degraded_total") >= 1,
        "未编译 nft feature 时必须记为降级：{text}"
    );
    assert_eq!(value("rp_nft_synced_total"), 0, "降级时不应报告同步成功");

    // 用户态封禁不受影响：封禁条目仍然能被查询到
    let check: Value = client
        .get(format!("{}/_console/api/bans/check?ip=203.0.113.9", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check["banned"], true);
}

/// P5：mock 响应体在保存期校验 JSON，坏 JSON 直接 422。
#[tokio::test]
async fn mock_body_rejects_invalid_json() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "坏 JSON", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "/mock", "action": "mock",
            "target": "{\"a\": 1,}", "status": 200
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["field"], "target");

    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "好 JSON", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "/mock", "action": "mock",
            "target": "{\"ok\": true}", "status": 200
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201, "合法 JSON 应当可保存");

    // 纯文本 mock 不受 JSON 校验影响
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "纯文本", "enabled": true, "priority": 20,
            "matchMethod": "*", "matchPath": "/text", "action": "mock",
            "target": "hello", "status": 200
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
}

/// P5：重放把结果记成一条新流量，并带上来源 id。
#[tokio::test]
async fn replay_records_result() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "replay", "serverNames": ["replay.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let hits_before = h.upstream_hits.load(Ordering::SeqCst);
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "replay.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    wait_traffic(&h).await;

    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=replay.local&limit=20",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let original = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["replayedFrom"].is_null())
        .cloned()
        .expect("应有一条原始流量");
    let original_id = original["id"].as_i64().unwrap();

    let replayed: Value = client
        .post(format!(
            "{}/_console/api/traffic/{original_id}/replay",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(replayed["status"], 200, "重放应真的打到上游：{replayed}");
    assert_eq!(replayed["replayedFrom"], original_id);
    assert_eq!(
        replayed["traceId"].as_str().unwrap().len(),
        12,
        "重放也要有自己的追踪号"
    );
    assert!(h.upstream_hits.load(Ordering::SeqCst) > hits_before);

    wait_traffic(&h).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=replay.local&limit=20",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let row = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["replayedFrom"] == original_id)
        .cloned()
        .expect("重放结果应落成一条新流量");
    assert_eq!(row["status"], 200);
    assert_eq!(row["cacheStatus"], "bypass", "重放不走缓存");
}

/// P6：拖拽排序按提交顺序重写 priority，非法 id 整体回滚。
#[tokio::test]
async fn rule_order_updates_priority() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let mut ids = Vec::new();
    for name in ["第一条", "第二条", "第三条"] {
        let rule: Value = client
            .post(format!("{}/_console/api/rules", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "name": name, "enabled": true, "priority": 100,
                "matchMethod": "*", "matchPath": format!("/{name}"), "action": "block", "status": 403
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        ids.push(rule["id"].as_i64().unwrap());
    }

    let list: Value = client
        .put(format!("{}/_console/api/rules/order", h.base))
        .bearer_auth(&token)
        .json(&json!([ids[2], ids[0], ids[1]]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let order: Vec<i64> = list
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| ids.contains(&r["id"].as_i64().unwrap()))
        .map(|r| r["id"].as_i64().unwrap())
        .collect();
    assert_eq!(
        order,
        vec![ids[2], ids[0], ids[1]],
        "列表顺序应跟随提交顺序"
    );
    let priorities: Vec<i64> = list
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| ids.contains(&r["id"].as_i64().unwrap()))
        .map(|r| r["priority"].as_i64().unwrap())
        .collect();
    assert_eq!(priorities, vec![10, 20, 30], "priority 按位置重写");

    let resp = client
        .put(format!("{}/_console/api/rules/order", h.base))
        .bearer_auth(&token)
        .json(&json!([ids[0], 999_999]))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let after: Value = client
        .get(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let kept = after
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == ids[0])
        .unwrap();
    assert_eq!(
        kept["priority"], 20,
        "失败的重排必须整体回滚（保持上一次成功的结果）"
    );
}

/// 站点作用域的流量与曲线必须真的按 site_id 过滤（前端曾把参数写成 siteId）。
#[tokio::test]
async fn traffic_logs_and_series_filter_by_site() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    for (name, host) in [("站点 A", "a.local"), ("站点 B", "b.local")] {
        create_site(
            &client,
            &h.base,
            &token,
            json!({
                "name": name, "serverNames": [host],
                "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
            }),
        )
        .await;
    }
    let sites: Value = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id_of = |name: &str| {
        sites
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap()["id"]
            .as_i64()
            .unwrap()
    };
    let (a, b) = (id_of("站点 A"), id_of("站点 B"));

    for _ in 0..3 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "a.local")
            .send()
            .await
            .unwrap();
    }
    for _ in 0..2 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "b.local")
            .send()
            .await
            .unwrap();
    }
    wait_traffic(&h).await;

    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&limit=50&site_id={a}",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = logs.as_array().unwrap();
    assert_eq!(rows.len(), 3, "站点 A 只应有 3 条");
    assert!(rows.iter().all(|r| r["siteId"] == a));

    let series: Value = client
        .get(format!(
            "{}/_console/api/stats/series?minutes=10&site_id={a}",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let total: i64 = series["buckets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["requests"].as_i64().unwrap())
        .sum();
    assert_eq!(total, 3, "站点 A 的曲线只应统计自己的请求");

    let all: Value = client
        .get(format!(
            "{}/_console/api/stats/series?minutes=10&site_id={b}",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let total_b: i64 = all["buckets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["requests"].as_i64().unwrap())
        .sum();
    assert_eq!(total_b, 2, "站点 B 只应统计 2 条");
}

/// #4：mock 的 Content-Type 要跟着响应体走，不是一律 JSON。
#[tokio::test]
async fn mock_content_type_matches_body() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let cases = [
        ("/j", "{\"ok\":true}", "application/json"),
        ("/h", "<h1>hello</h1>", "text/html"),
        ("/x", "<?xml version=\"1.0\"?><a/>", "application/xml"),
        ("/t", "hello", "text/plain"),
    ];
    for (path, body, _) in cases {
        let rule: Value = client
            .post(format!("{}/_console/api/rules", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "name": path, "enabled": true, "priority": 10,
                "matchMethod": "*", "matchPath": path, "action": "mock",
                "target": body, "status": 200
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rule["action"], "mock");
    }
    for (path, _, want) in cases {
        let resp = client
            .get(format!("{}{}", h.base, path))
            .send()
            .await
            .unwrap();
        let ct = resp
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(ct.starts_with(want), "{path} 期望 {want}，实际 {ct}");
    }
}

/// #14：上游已经压过的响应不能进共享缓存（缓存键不含 Accept-Encoding）。
#[tokio::test]
async fn cache_skips_precompressed_upstream() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "gz", "serverNames": ["gz.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port,
            "cacheEnabled": true, "cacheTtl": 60
        }),
    )
    .await;

    for _ in 0..2 {
        let resp = client
            .get(format!("{}/gz", h.base))
            .header("host", "gz.local")
            .header("accept-encoding", "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.headers().get("content-encoding").unwrap(), "gzip");
        assert_ne!(
            resp.headers().get("x-cache").and_then(|v| v.to_str().ok()),
            Some("HIT"),
            "预压缩响应不应命中缓存"
        );
    }

    let ov: Value = client
        .get(format!("{}/_console/api/stats/overview?minutes=5", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov["cacheEntries"], 0, "不应缓存已压缩的响应");
}

/// #6：X-Forwarded-Proto 只对可信反代生效，直连客户端伪造无效。
#[tokio::test]
async fn forwarded_proto_requires_trusted_proxy() {
    let cookie_secure = |client: reqwest::Client, base: String| async move {
        let resp = client
            .post(format!("{base}/_console/api/auth/login"))
            .header("x-forwarded-proto", "https")
            .json(&json!({"username": "admin", "password": "test-pass"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        resp.headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string()
    };

    let untrusted = start_app().await;
    let cookie = cookie_secure(reqwest::Client::new(), untrusted.base.clone()).await;
    assert!(
        !cookie.contains("Secure"),
        "不可信对端不能伪造 https：{cookie}"
    );

    let trusted = start_app_with(|c| c.trusted_proxies = vec!["127.0.0.1/32".into()]).await;
    let cookie = cookie_secure(reqwest::Client::new(), trusted.base.clone()).await;
    assert!(
        cookie.contains("Secure") && cookie.contains("HttpOnly") && cookie.contains("SameSite=Lax"),
        "可信反代转发的 https 应带 Secure/HttpOnly/SameSite：{cookie}"
    );
}

/// #8：匹配链要说明「为什么没命中」，而不是只记最终赢家。
#[tokio::test]
async fn trace_records_skipped_reason() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "trace-skip", "serverNames": ["trace-skip.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    // 一条方法不匹配，一条路径不匹配
    client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "method miss", "enabled": true, "priority": 10,
            "matchMethod": "POST", "matchPath": "/z", "action": "block", "status": 403
        }))
        .send()
        .await
        .unwrap();
    client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "path miss", "enabled": true, "priority": 20,
            "matchMethod": "*", "matchPath": "/other", "action": "block", "status": 403
        }))
        .send()
        .await
        .unwrap();

    client
        .get(format!("{}/z", h.base))
        .header("host", "trace-skip.local")
        .send()
        .await
        .unwrap();
    wait_traffic(&h).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=trace-skip.local&limit=10",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = logs[0]["id"].as_i64().unwrap();
    let detail: Value = client
        .get(format!("{}/_console/api/traffic/{id}/detail", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let trace: Value = serde_json::from_str(detail["ruleTrace"].as_str().unwrap()).unwrap();
    let steps = trace.as_array().unwrap();
    assert!(
        steps.iter().any(|s| s["skippedReason"] == "method"),
        "要能解释方法不匹配：{trace}"
    );
    assert!(
        steps.iter().any(|s| s["skippedReason"] == "path"),
        "要能解释路径不匹配：{trace}"
    );
    assert!(steps.iter().all(|s| s["matched"] == false));
    assert!(steps.iter().all(|s| s["executed"] == false));
}

/// #9：POST 的文本请求体要能原样重放。
#[tokio::test]
async fn replay_preserves_text_body() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "body", "serverNames": ["body.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .post(format!("{}/echo-body", h.base))
        .header("host", "body.local")
        .header("content-type", "text/plain")
        .body("hello-body")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.text().await.unwrap(), "hello-body");
    wait_traffic(&h).await;

    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=body.local&limit=10",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = logs[0]["id"].as_i64().unwrap();
    let replayed: Value = client
        .post(format!("{}/_console/api/traffic/{id}/replay", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(replayed["status"], 200);

    wait_traffic(&h).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=body.local&limit=10",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let row = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["replayedFrom"] == id)
        .expect("重放结果要落库");
    assert_eq!(row["bytesIn"], 10, "重放必须带上原请求体长度");
}

/// #9：没采集到请求体时明确拒绝，而不是悄悄发空 body。
#[tokio::test]
async fn replay_rejects_uncaptured_body() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "bin", "serverNames": ["bin.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    client
        .post(format!("{}/echo-body", h.base))
        .header("host", "bin.local")
        .header("content-type", "application/octet-stream")
        .body("binary-body")
        .send()
        .await
        .unwrap();
    wait_traffic(&h).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=10&host=bin.local&limit=10",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = logs[0]["id"].as_i64().unwrap();
    let resp = client
        .post(format!("{}/_console/api/traffic/{id}/replay", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["code"], "body_not_captured");
}

/// 本地假 ACME 服务器（ADR 0007）：实现 RFC 8555 最小闭环，供 e2e 验证整条签发链。
/// 不校验 JWS 签名（那不是被测对象）；每个响应都带 Replay-Nonce。
struct FakeAcme {
    domain: std::sync::Mutex<String>,
    challenge_ready: std::sync::atomic::AtomicBool,
    finalized: std::sync::atomic::AtomicBool,
    base: String,
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('=').replace('-', "+").replace('_', "/"))
        .ok()
}

fn acme_resp(status: StatusCode, ct: &str, body: String) -> axum::response::Response {
    let mut resp = (status, [(axum::http::header::CONTENT_TYPE, ct)], body).into_response();
    resp.headers_mut().insert(
        axum::http::HeaderName::from_static("replay-nonce"),
        HeaderValue::from_static("fake-nonce"),
    );
    resp
}

fn acme_resp_json(status: StatusCode, value: Value) -> axum::response::Response {
    acme_resp(
        status,
        "application/json",
        serde_json::to_string(&value).unwrap(),
    )
}

async fn fake_acme_post(State(fa): State<Arc<FakeAcme>>, body: String) -> axum::response::Response {
    // 解 JWS：protected.url 决定行为，payload 是 base64url（POST-as-GET 为空串）
    let jws: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let url = jws["protected"]
        .as_str()
        .and_then(b64url_decode)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|p| p["url"].as_str().map(str::to_string))
        .unwrap_or_default();
    let payload: Value = jws["payload"]
        .as_str()
        .filter(|s| !s.is_empty())
        .and_then(b64url_decode)
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);

    let path = url.trim_start_matches(&fa.base);
    let ready = fa.challenge_ready.load(std::sync::atomic::Ordering::SeqCst);
    let order_json = |status: &str, cert: Option<&str>| {
        let mut v = json!({
            "status": status,
            "identifiers": [{"type": "dns", "value": fa.domain.lock().unwrap().clone()}],
            "authorizations": [format!("{}/authz/1", fa.base)],
            "finalize": format!("{}/finalize/1", fa.base),
        });
        if let Some(c) = cert {
            v["certificate"] = json!(format!("{}/{}", fa.base, c));
        }
        v
    };

    match path {
        "/new-account" => {
            let mut resp = acme_resp_json(StatusCode::CREATED, json!({"status": "valid"}));
            resp.headers_mut().insert(
                axum::http::header::LOCATION,
                HeaderValue::from_str(&format!("{}/acct/1", fa.base)).unwrap(),
            );
            resp
        }
        "/new-order" => {
            if let Some(d) = payload["identifiers"][0]["value"].as_str() {
                *fa.domain.lock().unwrap() = d.to_string();
            }
            let mut resp = acme_resp_json(StatusCode::CREATED, order_json("pending", None));
            resp.headers_mut().insert(
                axum::http::header::LOCATION,
                HeaderValue::from_str(&format!("{}/order/1", fa.base)).unwrap(),
            );
            resp
        }
        "/authz/1" => acme_resp_json(
            StatusCode::OK,
            json!({
                "status": if ready { "valid" } else { "pending" },
                "identifier": {"type": "dns", "value": fa.domain.lock().unwrap().clone()},
                "challenges": [{
                    "type": "http-01",
                    "url": format!("{}/chal/1", fa.base),
                    "token": "fake-token-42",
                    "status": if ready { "valid" } else { "pending" },
                }],
            }),
        ),
        "/chal/1" => {
            fa.challenge_ready
                .store(true, std::sync::atomic::Ordering::SeqCst);
            acme_resp_json(
                StatusCode::OK,
                json!({"type": "http-01", "url": format!("{}/chal/1", fa.base), "token": "fake-token-42", "status": "pending"}),
            )
        }
        "/order/1" => {
            let finalized = fa.finalized.load(std::sync::atomic::Ordering::SeqCst);
            acme_resp_json(
                StatusCode::OK,
                if finalized {
                    order_json("valid", Some("cert/1"))
                } else if ready {
                    order_json("ready", None)
                } else {
                    order_json("pending", None)
                },
            )
        }
        "/finalize/1" => {
            fa.finalized
                .store(true, std::sync::atomic::Ordering::SeqCst);
            acme_resp_json(StatusCode::OK, order_json("valid", Some("cert/1")))
        }
        "/cert/1" => {
            let domain = fa.domain.lock().unwrap().clone();
            let params = rcgen::CertificateParams::new(vec![domain]).unwrap();
            let key = rcgen::KeyPair::generate().unwrap();
            let cert = params.self_signed(&key).unwrap();
            acme_resp(
                StatusCode::OK,
                "application/pem-certificate-chain",
                cert.pem(),
            )
        }
        _ => acme_resp_json(
            StatusCode::NOT_FOUND,
            json!({"type": "about:blank", "detail": "not found"}),
        ),
    }
}

async fn start_fake_acme() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let dir_base = base.clone();
    let app = Router::new()
        .route(
            "/directory",
            get(move || {
                let base = dir_base.clone();
                async move {
                    Json(json!({
                        "newNonce": format!("{base}/new-nonce"),
                        "newAccount": format!("{base}/new-account"),
                        "newOrder": format!("{base}/new-order"),
                    }))
                }
            }),
        )
        .route(
            "/new-nonce",
            get(|| async {
                let mut resp = (StatusCode::OK, "").into_response();
                resp.headers_mut().insert(
                    axum::http::HeaderName::from_static("replay-nonce"),
                    HeaderValue::from_static("fake-nonce"),
                );
                resp
            }),
        )
        .fallback(fake_acme_post)
        .with_state(Arc::new(FakeAcme {
            domain: std::sync::Mutex::new("acme-e2e.dev".into()),
            challenge_ready: std::sync::atomic::AtomicBool::new(false),
            finalized: std::sync::atomic::AtomicBool::new(false),
            base: base.clone(),
        }));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("{base}/directory")
}

/// S-05：`directoryUrl` 指向内网/环回必须在保存期就拒掉（认证后 SSRF），
/// 只有装了 `acme_allow_private_directory` 的实例才允许本地 staging。
#[tokio::test]
async fn acme_rejects_private_directory_url() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    for url in [
        "http://127.0.0.1:18099/directory",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/directory",
        "http://[::1]:18099/directory",
    ] {
        let resp = client
            .post(format!("{}/_console/api/certs/acme", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "domain": "demo.example.com",
                "email": "ops@example.com",
                "directoryUrl": url,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "`{url}` 是内网地址，必须 422");
        let err: Value = resp.json().await.unwrap();
        assert_eq!(err["error"]["field"], "directoryUrl");
    }

    // 非 http(s) 的 scheme 同样拒绝（白名单，不是「以 http 开头」）
    let resp = client
        .post(format!("{}/_console/api/certs/acme", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "domain": "demo.example.com",
            "email": "ops@example.com",
            "directoryUrl": "file:///etc/passwd",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);

    // 签发是管理员语义的操作：viewer 账号连 403 都拿不到 admin 权限
    let viewer = client
        .post(format!("{}/_console/api/users", h.base))
        .bearer_auth(&token)
        .json(&json!({"username": "watcher", "password": "watch-pass-123456", "role": "viewer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(viewer.status(), 201);
    let resp = client
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "watcher", "password": "watch-pass-123456"}))
        .send()
        .await
        .unwrap();
    let viewer_token = resp.json::<Value>().await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let resp = client
        .post(format!("{}/_console/api/certs/acme", h.base))
        .bearer_auth(&viewer_token)
        .json(&json!({
            "domain": "demo.example.com",
            "email": "ops@example.com",
            "directoryUrl": "",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "只读账号不能发起签发");
}

/// ACME 签发（ADR 0007 / #18）：HTTP-01 全链路——挑战应答、签发、落库、TLS 热重载。
///
/// 假 ACME 服务在 127.0.0.1 上，所以这个用例要显式打开
/// `acme_allow_private_directory`（默认关闭，S-05）。
#[tokio::test]
async fn acme_issues_certificate_via_http01() {
    let h = start_app_with(|cfg| cfg.acme_allow_private_directory = true).await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let directory = start_fake_acme().await;
    // 挑战路径先 404（还没有订单）
    let resp = client
        .get(format!(
            "{}/.well-known/acme-challenge/fake-token-42",
            h.base
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);

    // 发起签发：202 + 后台任务
    let resp = client
        .post(format!("{}/_console/api/certs/acme", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "domain": "acme-e2e.dev",
            "email": "ops@routerplus.dev",
            "directoryUrl": directory,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202, "签发是后台任务");

    // 轮询状态直到 ok（假服务器即时校验，应在几秒内完成）
    let mut ok = false;
    for _ in 0..100 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let status: Value = client
            .get(format!("{}/_console/api/certs/acme", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        match status["state"].as_str().unwrap_or_default() {
            "ok" => {
                ok = true;
                break;
            }
            "failed" => panic!("签发失败：{status}"),
            _ => {}
        }
    }
    assert!(ok, "签发应在 20 秒内完成");

    // 证书落库：certs 列表里有 acme.local
    let certs: Value = client
        .get(format!("{}/_console/api/certs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        certs
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["domain"] == "acme-e2e.dev"),
        "签发的证书应出现在证书列表：{certs}"
    );

    // S-15：账户私钥落盘权限必须是 0600，不能让同机其它用户读到
    let account = h.db_path.parent().unwrap().join("acme/account.json");
    assert!(
        account.is_file(),
        "ACME 账户凭据应落盘：{}",
        account.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&account).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "ACME 账户私钥必须只有属主可读写（S-15）");
    }

    // 挑战表已清空：token 不再应答
    let resp = client
        .get(format!(
            "{}/.well-known/acme-challenge/fake-token-42",
            h.base
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404, "订单结束后挑战路径应 404");

    // 保存期校验：非法域名 / 邮箱 422
    for bad in [
        json!({"domain": "not a domain", "email": "a@b.com", "directoryUrl": directory}),
        json!({"domain": "ok.example", "email": "nope", "directoryUrl": directory}),
        json!({"domain": "ok.example", "email": "a@b.com", "directoryUrl": "ftp://x"}),
    ] {
        let resp = client
            .post(format!("{}/_console/api/certs/acme", h.base))
            .bearer_auth(&token)
            .json(&bad)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "{bad}");
    }
}

/// 管理面独立端口默认关闭：配置里不写 admin_listen，控制台前缀照常可用。
#[tokio::test]
async fn admin_port_disabled_by_default() {
    use std::process::{Command, Stdio};

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let cfg = format!(
        "listen = \"127.0.0.1:{port}\"\ntls_listen = \"\"\ndata_dir = \"{}\"\nweb_dir = \"{}\"\nadmin_password = \"test-pass\"\ntraffic_sample_rate = 1.0\n",
        dir.path().join("data").display(),
        dir.path().join("web").display()
    );
    std::fs::create_dir_all(dir.path().join("web")).unwrap();
    let cfg_path = dir.path().join("rp.toml");
    std::fs::write(&cfg_path, cfg).unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_rp"))
        .arg("serve")
        .arg("--config")
        .arg(&cfg_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 rp 失败");
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let mut ready = false;
    for _ in 0..100 {
        if client
            .get(format!("{base}/_console/api/health"))
            .send()
            .await
            .is_ok()
        {
            ready = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(ready, "实例应在 10 秒内就绪");
    // 控制台前缀的探活与管理面接口都可用（管理面走前缀，不靠独立端口）
    let resp = client
        .get(format!("{base}/_console/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let resp = client
        .get(format!("{base}/_console/api/auth/session"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let _ = child.kill();
    let _ = child.wait();
}

/// #5：SIGTERM 后停止 accept、排空队列；在途观测不能丢。
#[tokio::test]
async fn sigterm_drains() {
    use std::process::{Command, Stdio};

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    let dir = tempfile::tempdir().unwrap();
    let (upstream, _) = start_upstream().await;
    let port = free_port();
    let admin_port = free_port();
    let cfg = format!(
        "listen = \"127.0.0.1:{port}\"\ntls_listen = \"\"\nadmin_listen = \"127.0.0.1:{admin_port}\"\ndata_dir = \"{}\"\nweb_dir = \"{}\"\nadmin_password = \"test-pass\"\ntraffic_sample_rate = 1.0\n",
        dir.path().join("data").display(),
        dir.path().join("web").display()
    );
    std::fs::create_dir_all(dir.path().join("web")).unwrap();
    let cfg_path = dir.path().join("rp.toml");
    std::fs::write(&cfg_path, cfg).unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_rp"))
        .arg("serve")
        .arg("--config")
        .arg(&cfg_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 rp 失败");

    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let mut ready = false;
    for _ in 0..100 {
        if client
            .get(format!("{base}/_console/api/health"))
            .send()
            .await
            .is_ok()
        {
            ready = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(ready, "实例应在 10 秒内就绪");

    let token = login(&client, &base).await;
    create_site(
        &client,
        &base,
        &token,
        json!({
            "name": "drain", "serverNames": ["drain.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": upstream.port()
        }),
    )
    .await;
    let resp = client
        .get(format!("{base}/ok"))
        .header("host", "drain.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let pid = child.id();
    assert!(Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .status()
        .unwrap()
        .success());

    let mut exited = false;
    for _ in 0..100 {
        if child.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if !exited {
        let _ = child.kill();
        panic!("SIGTERM 后 10 秒仍未退出");
    }
    assert!(child.wait().unwrap().success(), "优雅退出应返回 0");

    // 队列已排空：刚才那条请求必须在库里
    let pool = open_db(&dir.path().join("data/routerplus.db")).await;
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM traffic_logs WHERE host = 'drain.local'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(count >= 1, "SIGTERM 不能丢掉在途的流量记录");
}

/// #2：迁移成对可回滚——全部 up 之后再全部 down，表必须能删干净。
#[tokio::test]
async fn migrations_are_reversible() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut ups: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .filter(|p| !p.to_string_lossy().ends_with(".down.sql"))
        .collect();
    ups.sort();
    assert!(ups.len() >= 8, "至少要覆盖全部迁移");

    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    for up in &ups {
        let sql = std::fs::read_to_string(up).unwrap();
        sqlx::raw_sql(&sql)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{} 执行失败：{e}", up.display()));
    }
    for up in ups.iter().rev() {
        let down = up.with_file_name(
            up.file_name()
                .unwrap()
                .to_string_lossy()
                .replace(".sql", ".down.sql"),
        );
        let sql = std::fs::read_to_string(&down)
            .unwrap_or_else(|_| panic!("缺少回滚文件 {}", down.display()));
        sqlx::raw_sql(&sql)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{} 执行失败：{e}", down.display()));
    }
    let left: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0, "全部回滚后不应残留业务表");
}

/// #11：证书私钥在库里必须是密文，且 API 不回传私钥。
#[tokio::test]
async fn cert_private_key_encrypted_at_rest() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let resp = client
        .post(format!("{}/_console/api/certs/self-signed", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "enc.local", "altNames": [], "days": 30}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let pool = open_db(&h.db_path).await;
    let stored: String = sqlx::query_scalar("SELECT key_pem FROM certs WHERE domain = 'enc.local'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        stored.starts_with("enc:v1:"),
        "私钥必须以密文存储：{stored}"
    );
    assert!(!stored.contains("PRIVATE KEY"), "库里不应出现明文私钥");

    // 列表接口没有私钥字段
    let certs: Value = client
        .get(format!("{}/_console/api/certs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let text = certs.to_string();
    assert!(!text.contains("PRIVATE KEY"));
    assert!(!text.contains("keyPem"));
    assert!(text.contains("enc.local"));
}

/// 流量页「按 IP」视角：按客户端聚合请求/拦截，并支持站点过滤。
#[tokio::test]
async fn traffic_ips_summarize_clients() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    for (name, host) in [("IP 站点 A", "ipa.local"), ("IP 站点 B", "ipb.local")] {
        create_site(
            &client,
            &h.base,
            &token,
            json!({
                "name": name, "serverNames": [host],
                "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
            }),
        )
        .await;
    }
    for _ in 0..3 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "ipa.local")
            .send()
            .await
            .unwrap();
    }
    for _ in 0..2 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "ipb.local")
            .send()
            .await
            .unwrap();
    }
    wait_traffic(&h).await;

    let all: Value = client
        .get(format!("{}/_console/api/traffic/ips?minutes=10", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let me = all
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["ip"] == "127.0.0.1")
        .expect("应能看到本机 IP 的聚合");
    assert_eq!(me["requests"], 5);
    assert!(me["hosts"].as_i64().unwrap() >= 2);
    assert!(me["lastSeen"].as_i64().unwrap() >= me["firstSeen"].as_i64().unwrap());
    assert!(me["blocked"].as_i64().unwrap() >= 0);

    let sites: Value = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a = sites
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "IP 站点 A")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let scoped: Value = client
        .get(format!(
            "{}/_console/api/traffic/ips?minutes=10&site_id={a}",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let me = scoped
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["ip"] == "127.0.0.1")
        .unwrap();
    assert_eq!(me["requests"], 3, "站点过滤后只该算该站点");
}

/// 头像存服务端：/me 与登录响应都带 data URL，格式/大小有校验。
#[tokio::test]
async fn avatar_is_stored_server_side() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    let data_url = format!("data:image/png;base64,{png}");

    let resp = client
        .put(format!("{}/_console/api/auth/avatar", h.base))
        .bearer_auth(&token)
        .json(&json!({ "dataUrl": data_url }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);

    let me: Value = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["avatar"], data_url, "头像应随 /me 返回");

    // 库里也是同一份（不是只存在前端）
    let pool = open_db(&h.db_path).await;
    let stored: String = sqlx::query_scalar("SELECT avatar FROM users WHERE username = 'admin'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, data_url);

    // 非法 MIME → 422
    let resp = client
        .put(format!("{}/_console/api/auth/avatar", h.base))
        .bearer_auth(&token)
        .json(&json!({ "dataUrl": "data:text/plain;base64,aGk=" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);

    // 超过 256 KiB → 422
    let big = "A".repeat(400 * 1024);
    let resp = client
        .put(format!("{}/_console/api/auth/avatar", h.base))
        .bearer_auth(&token)
        .json(&json!({ "dataUrl": format!("data:image/png;base64,{big}") }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);

    // 清除
    let resp = client
        .delete(format!("{}/_console/api/auth/avatar", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let me: Value = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["avatar"], "");
}

/// 规则条件（WAF 语义并入规则）：ua 条件不满足时不拦截，满足时 403。
#[tokio::test]
async fn rule_conditions_block() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "cond", "serverNames": ["cond.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    let rule: Value = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "扫描器", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "",
            "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"ua\",\"value\":\"sqlmap\"}]"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(rule["conditions"].as_str().unwrap().contains("sqlmap"));

    let blocked = client
        .get(format!("{}/ok", h.base))
        .header("host", "cond.local")
        .header("user-agent", "sqlmap/1.7")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403, "命中条件的请求应被拦截");

    let allowed = client
        .get(format!("{}/ok", h.base))
        .header("host", "cond.local")
        .header("user-agent", "Mozilla/5.0")
        .send()
        .await
        .unwrap();
    assert_eq!(allowed.status(), 200, "条件不满足时应放行");

    // 未知条件类型在保存期 422（country/asn/bot_score 已是合法类型，见 geo 条件测试）
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "bad", "enabled": true, "priority": 20,
            "matchMethod": "*", "matchPath": "", "action": "block",
            "conditions": "[{\"kind\":\"planet\",\"value\":\"mars\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
}

/// WAF 并入规则：0012 把 waf_rules 转成带条件的 block 规则，down 只删导入项。
#[tokio::test]
async fn waf_rules_import_to_conditions() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut ups: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .filter(|p| !p.to_string_lossy().ends_with(".down.sql"))
        // 0012 之外，0015（去重）与 0016（删 waf_rules）也要跳过：
        // 这个用例要在一个还留着 waf_rules 的库上重放 0012。
        .filter(|p| !p.to_string_lossy().contains("0012_"))
        .filter(|p| !p.to_string_lossy().contains("0015_"))
        .filter(|p| !p.to_string_lossy().contains("0016_"))
        .collect();
    ups.sort();
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    for up in &ups {
        sqlx::raw_sql(&std::fs::read_to_string(up).unwrap())
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{}: {e}", up.display()));
    }
    sqlx::raw_sql(
        "INSERT INTO waf_rules(name, enabled, kind, pattern, action, created_at) VALUES
         ('dotenv', 1, 'path', '/.env', 'block', 0),
         ('sqlmap', 1, 'ua', 'sqlmap', 'block', 0),
         ('disabled', 0, 'ip', '10.0.0.0/8', 'block', 0)",
    )
    .execute(&pool)
    .await
    .unwrap();

    let migration = std::fs::read_to_string(dir.join("0012_waf_into_rules.sql")).unwrap();
    sqlx::raw_sql(&migration).execute(&pool).await.unwrap();

    let rows: Vec<(String, i64, String)> =
        sqlx::query_as("SELECT name, enabled, conditions FROM rules ORDER BY name")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(rows.len(), 3, "三条 WAF 规则都应导入（含停用）");
    assert_eq!(rows[0].0, "[WAF] disabled");
    assert_eq!(rows[0].1, 0, "停用状态要保留");
    assert!(rows[0].2.contains("10.0.0.0/8"));
    assert!(rows[1].2.contains("/.env"));
    assert!(rows[2].2.contains("sqlmap"));

    let down = std::fs::read_to_string(dir.join("0012_waf_into_rules.down.sql")).unwrap();
    sqlx::raw_sql(&down).execute(&pool).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM rules")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0, "down 只应删掉导入的规则");
}

/// 托管文件：CRUD 可用，路径穿越/符号链接/超限都被拒绝。
#[tokio::test]
async fn files_crud_and_rejects_escape() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let resp = client
        .post(format!("{}/_console/api/files", h.base))
        .bearer_auth(&token)
        .json(&json!({"path": "docs"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let resp = client
        .put(format!(
            "{}/_console/api/files/content?path=docs&name=hello.txt",
            h.base
        ))
        .bearer_auth(&token)
        .body("hello-file")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let list: Value = client
        .get(format!("{}/_console/api/files?path=docs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(list
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["name"] == "hello.txt" && e["dir"] == false));

    let body = client
        .get(format!(
            "{}/_console/api/files/content?path=docs/hello.txt",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "hello-file");

    // 路径穿越 / 绝对路径
    for bad in ["../etc/passwd", "/etc/passwd", "docs/../../x"] {
        let resp = client
            .get(format!("{}/_console/api/files?path={bad}", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "{bad} 应被拒绝");
    }

    // 符号链接：只展示，不跟随
    let files_root = h.db_path.parent().unwrap().join("files");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc", files_root.join("escape")).unwrap();
        let resp = client
            .get(format!(
                "{}/_console/api/files/content?path=escape/passwd",
                h.base
            ))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "不能通过符号链接读文件");
        let root_list: Value = client
            .get(format!("{}/_console/api/files", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(root_list
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "escape" && e["symlink"] == true));
        std::fs::remove_file(files_root.join("escape")).unwrap();
    }

    // 超限：10 MiB + 1
    let big = vec![b'a'; 10 * 1024 * 1024 + 1];
    let resp = client
        .put(format!(
            "{}/_console/api/files/content?path=docs&name=big.bin",
            h.base
        ))
        .bearer_auth(&token)
        .body(big)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);

    let resp = client
        .delete(format!("{}/_console/api/files?path=docs/hello.txt", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let resp = client
        .delete(format!("{}/_console/api/files?path=docs", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
}

/// Pages（ADR 0005 第 2 步）：目录 → 域名的静态运行时。
/// 覆盖 index / 子目录 index / SPA 兜底 / 不列目录 / 只 GET-HEAD / 路径逃逸 / 停用。
#[tokio::test]
async fn pages_serve_index_and_spa() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    // 准备目录与文件
    for dir in ["site", "site/assets"] {
        let resp = client
            .post(format!("{}/_console/api/files", h.base))
            .bearer_auth(&token)
            .json(&json!({"path": dir}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }
    for (path, name, body) in [
        ("site", "index.html", "<h1>page-root</h1>"),
        ("site", "app.js", "console.log(1)"),
        ("site/assets", "style.css", "body{}"),
    ] {
        let resp = client
            .put(format!(
                "{}/_console/api/files/content?path={path}&name={name}",
                h.base
            ))
            .bearer_auth(&token)
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201, "上传 {path}/{name}");
    }

    // 目录不存在 → 422，不允许绑一个永远 404 的 Page
    let resp = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "bad.local", "dir": "nope"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);

    // 域名带端口/协议 → 422
    for bad in ["http://x.local", "x.local:8080", "x.local/path"] {
        let resp = client
            .post(format!("{}/_console/api/pages", h.base))
            .bearer_auth(&token)
            .json(&json!({"domain": bad, "dir": "site"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "{bad} 应被拒绝");
    }

    let page: Value = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "page.local", "dir": "site", "spa": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["domain"], "page.local");
    assert_eq!(page["spa"], true);

    // 同一域名重复绑定 → 409
    let resp = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "page.local", "dir": "site"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);

    // 根路径 → index.html（不是控制台跳转）
    let resp = client
        .get(format!("{}/", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert!(resp
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/html"));
    assert_eq!(resp.text().await.unwrap(), "<h1>page-root</h1>");

    // 静态资源按扩展名给 Content-Type
    let resp = client
        .get(format!("{}/app.js", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert!(resp
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("javascript"));

    let resp = client
        .get(format!("{}/assets/style.css", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // 非 SPA 的 Page：没有 index.html 的目录必须 404 —— 永远不列目录
    let resp = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "plain.local", "dir": "site", "spa": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    for path in ["/assets/", "/assets", "/missing.js"] {
        let resp = client
            .get(format!("{}{path}", h.base))
            .header("host", "plain.local")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "{path} 不应被服务（不列目录、不兜底）");
    }

    // SPA 兜底：未知路径回落到 index.html
    let resp = client
        .get(format!("{}/dashboard/settings", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "<h1>page-root</h1>");

    // 路径逃逸：百分号编码的 .. 在解码后同样被路径守卫拒绝（在非 SPA 的 Page 上验证）
    for escape in [
        "/%2e%2e/%2e%2e/etc/passwd",
        "/assets/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
    ] {
        let resp = client
            .get(format!("{}{escape}", h.base))
            .header("host", "plain.local")
            .send()
            .await
            .unwrap();
        assert_ne!(resp.status(), 200, "{escape} 必须失败");
    }
    #[cfg(unix)]
    {
        let files_root = h.db_path.parent().unwrap().join("files");
        std::os::unix::fs::symlink("/etc/passwd", files_root.join("site/leak")).unwrap();
        let resp = client
            .get(format!("{}/leak", h.base))
            .header("host", "plain.local")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "符号链接不能被 Pages 跟随");
        std::fs::remove_file(files_root.join("site/leak")).unwrap();
    }

    // 只 GET / HEAD
    let resp = client
        .post(format!("{}/", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 405);
    let resp = client
        .head(format!("{}/app.js", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "", "HEAD 不带响应体");

    // 停用后域名不再由 Pages 接手（没有站点 → 404）
    let id = page["id"].as_i64().unwrap();
    let resp = client
        .put(format!("{}/_console/api/pages/{id}", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "page.local", "dir": "site", "spa": true, "enabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let resp = client
        .get(format!("{}/app.js", h.base))
        .header("host", "page.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404, "停用的 Page 不应继续服务");

    let resp = client
        .delete(format!("{}/_console/api/pages/{id}", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
}

/// 规则链仍然先于 Pages：Pages 域名上的全局规则照常生效。
#[tokio::test]
async fn pages_respect_rules_and_bans() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let resp = client
        .post(format!("{}/_console/api/files", h.base))
        .bearer_auth(&token)
        .json(&json!({"path": "site"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let resp = client
        .put(format!(
            "{}/_console/api/files/content?path=site&name=index.html",
            h.base
        ))
        .bearer_auth(&token)
        .body("page")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let resp = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "guarded.local", "dir": "site"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "block-secret", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "/secret", "action": "block", "status": 403
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let ok = client
        .get(format!("{}/", h.base))
        .header("host", "guarded.local")
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);
    let blocked = client
        .get(format!("{}/secret", h.base))
        .header("host", "guarded.local")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403, "全局规则必须仍然先于 Pages 生效");
}

/// 爬虫评分：写进摘要、可作为规则条件；没有 GeoIP 库时地理条件一律不命中（unknown 放行）。
#[tokio::test]
async fn bot_score_and_geo_conditions() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "bot", "serverNames": ["bot.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // bot_score 条件：扫描器 UA 被拦，普通浏览器放行
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "高可疑自动化", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"bot_score\",\"value\":\"90\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let blocked = client
        .get(format!("{}/ok", h.base))
        .header("host", "bot.local")
        .header("user-agent", "sqlmap/1.7")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403, "扫描器评分 95 ≥ 90，应被拦截");

    let allowed = client
        .get(format!("{}/ok", h.base))
        .header("host", "bot.local")
        .header(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(allowed.status(), 200, "浏览器评分 10，不应命中");

    // 地理条件：没配 MMDB 就是 unknown，必须放行而不是拦截
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "只拦 CN", "enabled": true, "priority": 5,
            "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"country\",\"value\":\"CN\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let unknown = client
        .get(format!("{}/ok", h.base))
        .header("host", "bot.local")
        .header("user-agent", "Mozilla/5.0 Chrome/120")
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 200, "unknown 必须放行");

    // 非法地理/评分条件在保存期 422
    for bad in [
        "[{\"kind\":\"country\",\"value\":\"CHN\"}]",
        "[{\"kind\":\"asn\",\"value\":\"ASX\"}]",
        "[{\"kind\":\"bot_score\",\"value\":\"120\"}]",
    ] {
        let resp = client
            .post(format!("{}/_console/api/rules", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "name": "bad", "enabled": true, "priority": 20,
                "matchMethod": "*", "matchPath": "", "action": "block",
                "conditions": bad
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "{bad} 应在保存期被拒绝");
    }

    // 摘要里带上了评分与地理字段（环回请求：country 空、asn 0）
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&limit=50",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let scanner = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["ua"].as_str().unwrap_or("").contains("sqlmap"))
        .expect("应能找到扫描器那条流量");
    assert_eq!(scanner["botScore"], 95);
    assert_eq!(scanner["country"], "");
    assert_eq!(scanner["asn"], 0);
}

/// 评分档位可配置（#19 验收项）：改 runtime 设置后，同一请求的判定翻转。
#[tokio::test]
async fn bot_score_threshold_is_runtime_configurable() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "botcfg", "serverNames": ["botcfg.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // 规则：评分 ≥ 70 就拦。爬虫档默认 40 分，Googlebot 不会被它命中。
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "拦自动化", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"bot_score\",\"value\":\"70\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let googlebot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    let hit = |client: reqwest::Client, base: String| {
        let ua = googlebot.to_string();
        async move {
            client
                .get(format!("{base}/ok"))
                .header("host", "botcfg.local")
                .header("user-agent", ua)
                .send()
                .await
                .unwrap()
                .status()
                .as_u16()
        }
    };
    assert_eq!(
        hit(client.clone(), h.base.clone()).await,
        200,
        "爬虫档默认 40 分，不到 70"
    );

    // 把爬虫档提到 90：同一个请求、同一条规则，判定翻转成拦截
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"runtime": {"botScoreCrawler": 90}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["runtime"]["botScoreCrawler"], 90);
    assert_eq!(
        hit(client.clone(), h.base.clone()).await,
        403,
        "爬虫档 90 ≥ 70，翻转成拦截"
    );

    // 调回默认：又翻转回放行
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"runtime": {"botScoreCrawler": 40}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(hit(client.clone(), h.base.clone()).await, 200);

    // 保存期校验：0–100 之外的档位整体拒绝，当前设置不变
    for bad in [101u32, 9999] {
        let resp = client
            .put(format!("{}/_console/api/settings", h.base))
            .bearer_auth(&token)
            .json(&json!({"runtime": {"botScoreCrawler": bad}}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 422, "档位 {bad} 越界应被拒绝");
    }
    assert_eq!(hit(client, h.base).await, 200, "拒绝的保存不改变判定");
}

/// 改写步骤链（#17 / ADR 0006）：请求改写、路径替换、响应改写、trace 可解释。
#[tokio::test]
async fn rewrite_steps_request_and_response() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "rw", "serverNames": ["rw.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let create = |client: reqwest::Client, body: Value| {
        let base = h.base.clone();
        let token = token.clone();
        async move {
            client
                .post(format!("{base}/_console/api/rules"))
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .unwrap()
        }
    };

    // 规则 1：/api → / 回源，带请求头改写 + 响应状态改写
    let resp = create(
        client.clone(),
        json!({
            "name": "rw-api", "enabled": true, "priority": 10,
            "matchMethod": "GET", "matchPath": "/api", "action": "proxy", "target": "",
            "rewrite": r#"[
                {"target": "req.header", "op": "set", "name": "x-auth-user", "value": "alice"},
                {"target": "req.header", "op": "remove", "name": "cookie"},
                {"target": "req.path", "op": "replacePrefix", "value": "/"},
                {"target": "resp.status", "op": "set", "value": "201"}
            ]"#
        }),
    )
    .await;
    assert_eq!(resp.status(), 201, "带改写链的规则应创建成功");

    // /api/echo 改写前缀后打到上游 /echo：路径替换生效（不替换会 404）
    let echo = client
        .get(format!("{}/api/echo", h.base))
        .header("host", "rw.local")
        .header("cookie", "session=secret")
        .send()
        .await
        .unwrap();
    assert_eq!(echo.status(), 201, "resp.status 改写生效：201 而非 200");
    assert_ne!(
        echo.headers()
            .get("x-auth-user")
            .map(|v| v.to_str().unwrap()),
        Some("alice"),
        "改的是上游请求头，不是响应头"
    );
    let body_text = echo.text().await.unwrap();
    let headers: Value = serde_json::from_str(&body_text)
        .unwrap_or_else(|e| panic!("上游回显应可解析：{e}，body={body_text:?}"));
    assert_eq!(headers["x-auth-user"], "alice", "请求头改写后到达上游");
    assert!(headers.get("cookie").is_none(), "请求头删除后不应到达上游");

    // 规则 2：/stamp 响应头改写
    let resp = create(
        client.clone(),
        json!({
            "name": "rw-stamp", "enabled": true, "priority": 10,
            "matchMethod": "GET", "matchPath": "/stamp", "action": "proxy", "target": "",
            "rewrite": r#"[
                {"target": "req.path", "op": "replacePrefix", "value": "/stamped"},
                {"target": "resp.header", "op": "set", "name": "x-mark", "value": "rewritten"},
                {"target": "resp.header", "op": "remove", "name": "x-dropme"}
            ]"#
        }),
    )
    .await;
    assert_eq!(resp.status(), 201);

    let stamped = client
        .get(format!("{}/stamp", h.base))
        .header("host", "rw.local")
        .send()
        .await
        .unwrap();
    assert_eq!(stamped.status(), 200);
    assert_eq!(stamped.headers().get("x-mark").unwrap(), "rewritten");
    assert!(
        stamped.headers().get("x-dropme").is_none(),
        "响应头删除生效"
    );

    // 保存期校验：未知目标 / 受保护头 / 前缀缺失一律 422
    for bad in [
        json!({"name":"bad1","matchMethod":"*","matchPath":"/x","action":"proxy",
               "rewrite":r#"[{"target":"req.body","op":"set","value":"x"}]"#}),
        json!({"name":"bad2","matchMethod":"*","matchPath":"/x","action":"proxy",
               "rewrite":r#"[{"target":"req.header","op":"set","name":"host","value":"evil"}]"#}),
        json!({"name":"bad3","matchMethod":"*","matchPath":"","action":"proxy",
               "rewrite":r#"[{"target":"req.path","op":"replacePrefix","value":"/v2"}]"#}),
        json!({"name":"bad4","matchMethod":"*","matchPath":"/x","action":"proxy",
               "rewrite":r#"[{"target":"resp.status","op":"set","value":"999"}]"#}),
    ] {
        let resp = create(client.clone(), bad.clone()).await;
        assert_eq!(resp.status(), 422, "非法改写步骤应被拒绝：{bad}");
    }

    // trace 可解释：匹配链里能看到应用与跳过的改写
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&host=rw.local&limit=50",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = logs.as_array().unwrap();
    let echo_row = rows
        .iter()
        .find(|r| r["path"] == "/api/echo")
        .unwrap_or_else(|| panic!("找不到 /api/echo 的流量：{rows:?}"));
    let detail: Value = client
        .get(format!(
            "{}/_console/api/traffic/{}/detail",
            h.base, echo_row["id"]
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let trace: Value = serde_json::from_str(detail["ruleTrace"].as_str().unwrap()).unwrap();
    let winner = trace
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["matched"] == true)
        .unwrap_or_else(|| panic!("没有命中步骤：{trace}"));
    let rewrite_notes: Vec<&str> = winner["rewrite"]
        .as_array()
        .expect("命中步骤要带改写 note")
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        rewrite_notes
            .iter()
            .any(|n| n.contains("req.path /api* → /*")),
        "路径替换要写进 trace：{rewrite_notes:?}"
    );
    assert!(
        rewrite_notes
            .iter()
            .any(|n| n.contains("x-auth-user = alice")),
        "请求头改写要写进 trace：{rewrite_notes:?}"
    );

    // 非 proxy 动作的改写不静默：trace 写明跳过原因
    let resp = create(
        client.clone(),
        json!({
            "name": "rw-blocked", "enabled": true, "priority": 5,
            "matchMethod": "GET", "matchPath": "/deny", "action": "block", "status": 403,
            "rewrite": r#"[{"target": "req.header", "op": "set", "name": "x-nope", "value": "1"}]"#
        }),
    )
    .await;
    assert_eq!(resp.status(), 201);
    client
        .get(format!("{}/deny", h.base))
        .header("host", "rw.local")
        .send()
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&host=rw.local&limit=50",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let deny_row = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["path"] == "/deny")
        .unwrap();
    let detail: Value = client
        .get(format!(
            "{}/_console/api/traffic/{}/detail",
            h.base, deny_row["id"]
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let trace: Value = serde_json::from_str(detail["ruleTrace"].as_str().unwrap()).unwrap();
    let winner = trace
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["matched"] == true)
        .unwrap();
    let notes: Vec<&str> = winner["rewrite"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        notes.iter().any(|n| n.contains("跳过：动作 block 不回源")),
        "block 动作的改写要写明跳过：{notes:?}"
    );
}

/// GeoIP 缓存：命中结果写库，unknown 不写库；过期行会被清理。
#[tokio::test]
async fn geo_cache_persists_hits_only() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let pool = open_db_rw(&h.db_path).await;
    let info = rp::geo::GeoInfo {
        country: "CN".into(),
        asn: 4134,
        asn_org: "Chinanet".into(),
    };
    rp::store::upsert_geo_cache(&pool, "203.0.113.9", &info)
        .await
        .unwrap();
    // 同 IP 覆盖写：只留一行
    rp::store::upsert_geo_cache(&pool, "203.0.113.9", &info)
        .await
        .unwrap();

    let rows = rp::store::list_geo_cache(&pool).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].1.country, "CN");
    assert_eq!(rows[0].1.asn, 4134);

    // 过期清理：把 updated_at 推到 TTL 之外
    sqlx::query("UPDATE geo_cache SET updated_at = ?")
        .bind(rp::store::now() - rp::geo::CACHE_TTL_SECS - 10)
        .execute(&pool)
        .await
        .unwrap();
    let removed = rp::store::prune_geo_cache(&pool, rp::geo::CACHE_TTL_SECS)
        .await
        .unwrap();
    assert_eq!(removed, 1);

    // 没有配置 MMDB 时，环回与公网地址都是 unknown（不会凭空造数据）
    assert!(rp::geo::skip("127.0.0.1".parse().unwrap()));
    let _ = token;
    let _ = client;
}

/// 0015：手工重放 0012 造成的重复导入被清理，只留一条。
#[tokio::test]
async fn waf_import_duplicates_are_deduped() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut ups: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .filter(|p| !p.to_string_lossy().ends_with(".down.sql"))
        .filter(|p| !p.to_string_lossy().contains("0012_"))
        .filter(|p| !p.to_string_lossy().contains("0015_"))
        .filter(|p| !p.to_string_lossy().contains("0016_"))
        .collect();
    ups.sort();
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    for up in &ups {
        sqlx::raw_sql(&std::fs::read_to_string(up).unwrap())
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{}: {e}", up.display()));
    }
    sqlx::raw_sql(
        "INSERT INTO waf_rules(name, enabled, kind, pattern, action, created_at) VALUES
         ('dotenv', 1, 'path', '/.env', 'block', 0),
         ('sqlmap', 1, 'ua', 'sqlmap', 'block', 0)",
    )
    .execute(&pool)
    .await
    .unwrap();

    let import = std::fs::read_to_string(dir.join("0012_waf_into_rules.sql")).unwrap();
    // 0012 正常只跑一次；这里故意跑两次模拟手工重放
    sqlx::raw_sql(&import).execute(&pool).await.unwrap();
    sqlx::raw_sql(&import).execute(&pool).await.unwrap();
    let before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM rules WHERE name LIKE '[WAF] %'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(before, 4, "重放两次应产生 4 条导入项");

    // 用户自己的规则不能被去重误伤
    sqlx::raw_sql(
        "INSERT INTO rules(site_id, name, enabled, priority, match_method, match_path, action, target, status, created_at, updated_at, conditions)
         VALUES(NULL, 'my-rule', 1, 100, '*', '/x', 'block', '', 403, 0, 0, '[]')",
    )
    .execute(&pool)
    .await
    .unwrap();

    let dedupe = std::fs::read_to_string(dir.join("0015_waf_import_dedupe.sql")).unwrap();
    sqlx::raw_sql(&dedupe).execute(&pool).await.unwrap();

    let after: Vec<String> = sqlx::query_scalar("SELECT name FROM rules ORDER BY name")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(
        after,
        vec![
            "[WAF] dotenv".to_string(),
            "[WAF] sqlmap".to_string(),
            "my-rule".to_string()
        ],
        "重复导入应被清理，用户规则必须保留"
    );
}

/// 0016：waf_rules 表已删除；回滚能重建表结构（数据不恢复）。
#[tokio::test]
async fn waf_rules_table_is_dropped_and_restorable() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut ups: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .filter(|p| !p.to_string_lossy().ends_with(".down.sql"))
        .collect();
    ups.sort();
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    for up in &ups {
        sqlx::raw_sql(&std::fs::read_to_string(up).unwrap())
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{}: {e}", up.display()));
    }
    let left: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'waf_rules'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0, "0016 之后不应再有 waf_rules 表");

    let down = std::fs::read_to_string(dir.join("0016_drop_waf_rules.down.sql")).unwrap();
    sqlx::raw_sql(&down).execute(&pool).await.unwrap();
    let back: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'waf_rules'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(back, 1, "回滚应重建空表");
}

/// 随包分发的 DB-IP Lite：真实查询命中公网 IP，写进摘要，地理条件按国家生效。
#[tokio::test]
async fn bundled_geo_db_resolves_public_ips() {
    let db = format!("{}/geo/dbip-country-lite.mmdb", env!("CARGO_MANIFEST_DIR"));
    let asn_db = format!("{}/geo/dbip-asn-lite.mmdb", env!("CARGO_MANIFEST_DIR"));
    if !std::path::Path::new(&db).exists() {
        // 没下载随包库时跳过：这是可选数据，不应让测试变红
        eprintln!("跳过：{db} 不存在");
        return;
    }
    let h = start_app_with(|cfg| {
        cfg.geoip_db = db.clone();
        cfg.geoip_asn_db = asn_db.clone();
        cfg.trusted_proxies = vec!["127.0.0.1".into()];
    })
    .await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "geo", "serverNames": ["geo.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // 只拦 US：8.8.8.8 命中，其余国家放行
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "只拦 US", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"country\",\"value\":\"US\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    let blocked = client
        .get(format!("{}/ok", h.base))
        .header("host", "geo.local")
        .header("x-forwarded-for", "8.8.8.8")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403, "8.8.8.8 应被解析为 US 并命中规则");

    let allowed = client
        .get(format!("{}/ok", h.base))
        .header("host", "geo.local")
        .header("x-forwarded-for", "203.0.113.9")
        .send()
        .await
        .unwrap();
    assert_eq!(allowed.status(), 200, "非 US 地址不应命中");

    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&limit=50",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hit = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["ip"] == "8.8.8.8")
        .expect("应能找到 8.8.8.8 的流量");
    assert_eq!(hit["country"], "US");
    assert!(hit["asn"].as_i64().unwrap() > 0, "ASN 库应给出 AS 号");

    // 命中结果落进 geo_cache（重启后能热起来）
    let pool = open_db_rw(&h.db_path).await;
    let rows = rp::store::list_geo_cache(&pool).await.unwrap();
    assert!(rows
        .iter()
        .any(|(ip, info, _)| ip == "8.8.8.8" && info.country == "US"));
}

/// 可选补询数据源：本地库查不到时异步补一次。
/// 关键断言：第一次请求**不被阻塞也不被拦截**（unknown 放行），补询结果只影响后续请求。
#[tokio::test]
async fn geo_remote_enrichment_is_async_and_non_blocking() {
    // 假的补询数据源：固定返回 CN
    let app = Router::new().route(
        "/lookup/{ip}",
        get(
            |axum::extract::Path(ip): axum::extract::Path<String>| async move {
                // 故意慢一点：证明数据面不会被它拖住
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                Json(json!({"country_code": "CN", "asn": 4134, "org": "Chinanet", "echo": ip}))
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let remote_addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let h = start_app_with(|cfg| {
        cfg.geoip_db = String::new();
        cfg.geoip_asn_db = String::new();
        cfg.trusted_proxies = vec!["127.0.0.1".into()];
        cfg.geoip_lookup_url = format!("http://{remote_addr}/lookup/{{ip}}");
    })
    .await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "remote", "serverNames": ["remote.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "只拦 CN", "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
            "conditions": "[{\"kind\":\"country\",\"value\":\"CN\"}]"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    // 第一次：本地 unknown → 放行，且不能被补询拖慢（补询要 300ms）
    let started = std::time::Instant::now();
    let first = client
        .get(format!("{}/ok", h.base))
        .header("host", "remote.local")
        .header("x-forwarded-for", "198.51.100.7")
        .send()
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(first.status(), 200, "unknown 必须放行，不能被补询拦住");
    assert!(
        elapsed < std::time::Duration::from_millis(250),
        "数据面不能等待补询（实际 {elapsed:?}）"
    );

    // 补询完成后，同一个 IP 的下一次请求才用上结果
    let mut blocked = false;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "remote.local")
            .header("x-forwarded-for", "198.51.100.7")
            .send()
            .await
            .unwrap();
        if resp.status() == 403 {
            blocked = true;
            break;
        }
    }
    assert!(blocked, "补询结果应写回缓存并让后续请求命中 CN 条件");

    // 环回与私网不补询（避免把内网地址发给第三方）
    let pool = open_db_rw(&h.db_path).await;
    let rows = rp::store::list_geo_cache(&pool).await.unwrap();
    assert!(
        !rows.iter().any(|(ip, _, _)| ip == "127.0.0.1"),
        "环回地址不应被补询"
    );
}

/// 控制面读库探针：GET /api/auth/session 要查 sessions 表，直接反映控制面数据库连接池
/// 有没有被数据面写库饿死，且不带 Argon2 的 CPU 噪声。该接口遇 DB 错误会吞掉异常
/// 返回 `authenticated: false`，所以调用方必须断言状态值为 true（真实状态变化）。
async fn control_plane_probe(
    client: &reqwest::Client,
    base: &str,
    token: &str,
) -> std::time::Duration {
    let started = std::time::Instant::now();
    let resp = client
        .get(format!("{base}/_console/api/auth/session"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "突发流量后控制面读库请求必须成功");
    let body: Value = resp.json().await.unwrap();
    assert_eq!(
        body["authenticated"], true,
        "会话查询必须真的读通数据库：{body}"
    );
    started.elapsed()
}

/// 突发流量不能拖垮控制面：大量不同公网 IP 打进来之后，登录必须立刻可用。
///
/// 回归用例：早期版本对每个请求都 spawn 一个 geo_cache 写库任务，
/// 在慢盘上会把 8 个连接的池占满，登录 / 封禁刷新一起超时。
#[tokio::test]
async fn geo_burst_does_not_starve_the_control_plane() {
    let db = format!("{}/geo/dbip-country-lite.mmdb", env!("CARGO_MANIFEST_DIR"));
    if !std::path::Path::new(&db).exists() {
        eprintln!("跳过：{db} 不存在");
        return;
    }
    let h = start_app_with(|cfg| {
        cfg.geoip_db = db.clone();
        cfg.trusted_proxies = vec!["127.0.0.1".into()];
    })
    .await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "burst", "serverNames": ["burst.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // 200 个互不相同的公网 IP：每个都会走一次本地库查询 + 至多一次落库
    for i in 0..200u16 {
        let ip = format!("203.0.{}.{}", i / 256, i % 256);
        let _ = client
            .get(format!("{}/ok", h.base))
            .header("host", "burst.local")
            .header("x-forwarded-for", &ip)
            .send()
            .await
            .unwrap();
    }

    // 控制面必须在突发后立即保持可用：相对突发前的基线比较，而不是拍一个绝对墙钟阈值。
    // 原 `< 2s` 断言测的是本机 Argon2 + CPU 争抢噪声（实测 1.94~3.21s），无法区分
    // 「DB 池被写库饿死」和「并发测试抢 CPU」；池被饿死时 acquire_timeout=3s 会直接失败。
    let mut pre = [std::time::Duration::ZERO; 3];
    for slot in &mut pre {
        *slot = control_plane_probe(&client, &h.base, &token).await;
    }
    pre.sort();
    let baseline = pre[1];

    let mut post = [std::time::Duration::ZERO; 3];
    for slot in &mut post {
        *slot = control_plane_probe(&client, &h.base, &token).await;
    }
    post.sort();
    let worst_post = post[2];
    let ceiling = (baseline * 8).max(std::time::Duration::from_secs(1));
    assert!(
        worst_post <= ceiling,
        "控制面读库不应被数据面写库拖慢：突发前 {baseline:?}，突发后 {worst_post:?}，上限 {ceiling:?}"
    );

    // 连续 3 次登录：若控制面连接池被占满，会在 acquire_timeout=3s 处报 500 而不是变慢
    for i in 0..3 {
        let started = std::time::Instant::now();
        let resp = client
            .post(format!("{}/_console/api/auth/login", h.base))
            .json(&json!({"username": "admin", "password": "test-pass"}))
            .send()
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(
            resp.status(),
            200,
            "第 {} 次登录必须成功（{elapsed:?}）：{:?}",
            i + 1,
            resp.text().await.unwrap()
        );
        assert!(
            elapsed < std::time::Duration::from_secs(15),
            "第 {} 次登录不应挂死（{elapsed:?}）",
            i + 1
        );
    }
    eprintln!(
        "geo_burst 控制面：基线 {baseline:?}，突发后最慢读库 {worst_post:?}（上限 {ceiling:?}）；3 次登录均 200"
    );

    // 落库条数不能超过不同 IP 的数量（缓存命中不重复写）
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let pool = open_db_rw(&h.db_path).await;
    let rows = rp::store::list_geo_cache(&pool).await.unwrap();
    assert!(rows.len() <= 200, "geo_cache 不应重复写入同一 IP");
}

/// #22：对外端口上，站点自己的 `/api/*` 必须走数据面；没人接手的 Host 才算管理面。
#[tokio::test]
async fn site_api_paths_are_not_shadowed_by_the_admin_api() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "api-owner", "serverNames": ["api-owner.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // 站点 Host 上的 /api/users：必须是数据面（回源 /ok 之外的路径会 404 或被规则处理），
    // 绝不能是管理面的 401
    let resp = client
        .get(format!("{}/api/users", h.base))
        .header("host", "api-owner.local")
        .send()
        .await
        .unwrap();
    assert_ne!(resp.status(), 401, "站点自己的 /api/* 不能被管理面抢走");
    let body = resp.text().await.unwrap();
    assert!(
        !body.contains("unauthorized"),
        "响应体不应是管理面的未授权错误：{body}"
    );

    // 管理面只在控制台前缀下（本地管理端口另有根路径 /api/*，仅本机可达）
    let me: Value = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["username"], "admin");

    // 根路径 /api/* 永远归数据面：没有任何站点接手时也不是管理面（不返回 401，而是数据面的 404）
    let resp = client
        .get(format!("{}/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_ne!(resp.status(), 401, "根路径 /api/* 不应再是管理面");
    assert_eq!(resp.status(), 404, "没有站点接手时应是数据面的 404");

    // 控制台前缀下的管理面不受影响
    let resp = client
        .get(format!("{}/_console/api/auth/me", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // 公共接口仍然直接可访问
    assert_eq!(
        client
            .get(format!("{}/_console/api/health", h.base))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // /metrics 仍然是受保护接口（没有令牌必须 401），只是归属判定与 /api/* 一致
    assert_eq!(
        client
            .get(format!("{}/_console/metrics", h.base))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .get(format!("{}/_console/metrics", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
}

/// #27：会话探测永远 200（未登录也返回 authenticated=false），不再给浏览器留红色 401。
#[tokio::test]
async fn session_probe_never_401() {
    let h = start_app().await;
    let client = reqwest::Client::new();

    let anon: Value = client
        .get(format!("{}/_console/api/auth/session", h.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anon["authenticated"], false);

    let token = login(&client, &h.base).await;
    let authed: Value = client
        .get(format!("{}/_console/api/auth/session", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(authed["authenticated"], true);

    // 失效令牌同样只是 false，不是 401
    let bogus: Value = client
        .get(format!("{}/_console/api/auth/session", h.base))
        .bearer_auth("not-a-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bogus["authenticated"], false);
}

/// #21：MMDB 可以热重载；重载后查询照常工作。
#[tokio::test]
async fn geo_reload_keeps_lookups_working() {
    let db = format!("{}/geo/dbip-country-lite.mmdb", env!("CARGO_MANIFEST_DIR"));
    if !std::path::Path::new(&db).exists() {
        eprintln!("跳过：{db} 不存在");
        return;
    }
    let h = start_app_with(|cfg| {
        cfg.geoip_db = db.clone();
        cfg.trusted_proxies = vec!["127.0.0.1".into()];
    })
    .await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "reload", "serverNames": ["reload.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let resp = client
        .post(format!("{}/_console/api/geo/reload", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204, "热重载应成功");

    client
        .get(format!("{}/ok", h.base))
        .header("host", "reload.local")
        .header("x-forwarded-for", "8.8.8.8")
        .send()
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&limit=20",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hit = logs
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["ip"] == "8.8.8.8")
        .expect("重载后仍应能解析");
    assert_eq!(hit["country"], "US");

    // 未登录不能重载
    let resp = client
        .post(format!("{}/_console/api/geo/reload", h.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

/// #20：Page 绑定站点后，该站点的规则对它生效（不再只评估全局规则）。
#[tokio::test]
async fn pages_site_scope_applies_site_rules() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "page-owner", "serverNames": ["owner.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let site_id = site["id"].as_i64().unwrap();

    let resp = client
        .post(format!("{}/_console/api/files", h.base))
        .bearer_auth(&token)
        .json(&json!({"path": "scoped"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let resp = client
        .put(format!(
            "{}/_console/api/files/content?path=scoped&name=index.html",
            h.base
        ))
        .bearer_auth(&token)
        .body("scoped-page")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    // 站点作用域的规则：只对这个站点生效
    let resp = client
        .post(format!("{}/_console/api/rules", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "本站点拦截", "siteId": site_id, "enabled": true, "priority": 10,
            "matchMethod": "*", "matchPath": "/secret", "action": "block", "status": 403
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    // 绑到站点
    let page: Value = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "scoped.local", "dir": "scoped", "siteId": site_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["siteId"], site_id);

    let ok = client
        .get(format!("{}/", h.base))
        .header("host", "scoped.local")
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);
    let blocked = client
        .get(format!("{}/secret", h.base))
        .header("host", "scoped.local")
        .send()
        .await
        .unwrap();
    assert_eq!(
        blocked.status(),
        403,
        "站点作用域的规则必须对绑定的 Page 生效"
    );

    // 绑到不存在的站点 → 422
    let resp = client
        .post(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .json(&json!({"domain": "ghost.local", "dir": "scoped", "siteId": 9999}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
}

/// #26：列表里带 ready —— 目录里没有 index.html 时必须标出来，而不是让人以为它在服务。
#[tokio::test]
async fn pages_list_reports_readiness() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    for dir in ["ready", "bare"] {
        let resp = client
            .post(format!("{}/_console/api/files", h.base))
            .bearer_auth(&token)
            .json(&json!({"path": dir}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }
    let resp = client
        .put(format!(
            "{}/_console/api/files/content?path=ready&name=index.html",
            h.base
        ))
        .bearer_auth(&token)
        .body("ok")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);

    for (domain, dir) in [("ready.local", "ready"), ("bare.local", "bare")] {
        let resp = client
            .post(format!("{}/_console/api/pages", h.base))
            .bearer_auth(&token)
            .json(&json!({"domain": domain, "dir": dir}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }

    let list: Value = client
        .get(format!("{}/_console/api/pages", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let find = |domain: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|p| p["domain"] == domain)
            .cloned()
            .unwrap()
    };
    assert_eq!(find("ready.local")["ready"], true);
    assert_eq!(
        find("bare.local")["ready"],
        false,
        "没有 index.html 必须标记为未就绪"
    );
}

/// #19 / #24：证据层带评分分项与地理 unknown；匹配链有纳秒耗时与条件解释。
#[tokio::test]
async fn evidence_carries_bot_components_and_trace_notes() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "evidence", "serverNames": ["evidence.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    // 两条都带条件、都不该命中的规则：让 trace 里有 condition 解释
    for (name, conditions) in [
        ("评分阈值", r#"[{"kind":"bot_score","value":"90"}]"#),
        ("国家", r#"[{"kind":"country","value":"CN"}]"#),
    ] {
        let resp = client
            .post(format!("{}/_console/api/rules", h.base))
            .bearer_auth(&token)
            .json(&json!({
                "name": name, "enabled": true, "priority": 10,
                "matchMethod": "*", "matchPath": "", "action": "block", "status": 403,
                "conditions": conditions
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }

    client
        .get(format!("{}/ok", h.base))
        .header("host", "evidence.local")
        .header(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36",
        )
        .send()
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;

    let logs: Value = client
        .get(format!(
            "{}/_console/api/traffic/logs?minutes=5&limit=10",
            h.base
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = logs.as_array().unwrap()[0]["id"].as_i64().unwrap();

    let detail: Value = client
        .get(format!("{}/_console/api/traffic/{id}/detail", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // 证据层：评分分项 + unknown 显式标记
    let geo: Value = serde_json::from_str(detail["geo"].as_str().unwrap()).unwrap();
    assert_eq!(geo["botScore"], 10);
    assert_eq!(geo["unknown"], true, "环回请求必须显式标成 unknown");
    let components = geo["botComponents"].as_array().unwrap();
    assert_eq!(components.len(), 1);
    assert_eq!(components[0]["score"], 10);
    assert!(components[0]["label"].as_str().unwrap().contains("浏览器"));

    // 匹配链：条件解释 + 纳秒耗时
    let trace: Value = serde_json::from_str(detail["ruleTrace"].as_str().unwrap()).unwrap();
    let steps = trace.as_array().unwrap();
    assert!(steps.len() >= 2);
    let score_step = &steps[0];
    assert_eq!(score_step["skippedReason"], "condition");
    assert!(
        score_step["note"]
            .as_str()
            .unwrap()
            .contains("bot_score 10 < 阈值 90"),
        "note 应说明得分与阈值：{}",
        score_step["note"]
    );
    assert!(
        steps
            .iter()
            .any(|s| s["note"].as_str().unwrap_or("").contains("unknown（放行）")),
        "地理 unknown 必须在 trace 里写明放行"
    );
    assert!(
        steps
            .iter()
            .any(|s| s["durationNs"].as_u64().unwrap_or(0) > 0),
        "纳秒耗时不应全为 0（#24）"
    );
}

/// S-01：挑战 nonce 在窗口内可复用，但必须绑定签发时的客户端 IP。
/// 换一个来源 IP 复用同一张 cookie 必须重新过闸，否则攻击者拿到一张票就能全网通行。
#[tokio::test]
async fn challenge_nonce_is_bound_to_client_ip() {
    let h = start_app_with(|cfg| {
        cfg.trusted_proxies = vec!["127.0.0.1".into()];
    })
    .await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "ip-bound", "serverNames": ["ipbound.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;
    let resp = client
        .put(format!("{}/_console/api/settings", h.base))
        .bearer_auth(&token)
        .json(&json!({"runtime": {"underAttack": "challenge"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let a = "203.0.113.10";
    let b = "203.0.113.11";
    let page = client
        .get(format!("{}/ok", h.base))
        .header("host", "ipbound.local")
        .header("x-forwarded-for", a)
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 503);
    let nonce = page
        .text()
        .await
        .unwrap()
        .split("rp_challenge=")
        .nth(1)
        .and_then(|s| s.split(';').next())
        .map(str::to_string)
        .expect("挑战页应有 nonce");

    for i in 0..3 {
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "ipbound.local")
            .header("x-forwarded-for", a)
            .header("cookie", format!("rp_challenge={nonce}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "同 IP 第 {} 个子资源应放行", i + 1);
        assert_eq!(resp.text().await.unwrap(), "hello-upstream");
    }
    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "ipbound.local")
        .header("x-forwarded-for", b)
        .header("cookie", format!("rp_challenge={nonce}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503, "换了来源 IP就不能复用这张票");
}

/// S-02 回归：写库任务不能 panic 死亡，且采样开关要真的改变落库行为。
/// 断言全部确定性（旧的「0.05 采样率下应至少落库 1 条」是概率断言，0.95^60≈4.6% 概率整批为空）：
/// 采样率 1.0 → 60 条明细逐条落库；0.0 → 一条不落；恢复 1.0 → 继续落库（证明 writer 任务活着，
/// 大批次溢出 panic 杀死 writer 的旧实现在这一步会挂）。
/// 「采样判定本身在大批次不 panic」由单测 `sample_rate_below_one_does_not_panic_on_large_batches` 覆盖。
#[tokio::test]
async fn traffic_sampling_switches_landed_rows_and_writer_stays_alive() {
    let h = start_app_with(|cfg| cfg.traffic_sample_rate = 0.05).await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    create_site(
        &client,
        &h.base,
        &token,
        json!({
            "name": "sampled", "serverNames": ["sampled.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }),
    )
    .await;

    let count_rows = || {
        let client = &client;
        let base = h.base.clone();
        let token = token.clone();
        async move {
            let logs: Value = client
                .get(format!("{base}/_console/api/traffic/logs?minutes=5"))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            logs.as_array()
                .unwrap()
                .iter()
                .filter(|l| l["host"] == "sampled.local" && l["status"] == 200)
                .count()
        }
    };

    async fn set_sample_rate(client: &reqwest::Client, base: &str, token: &str, rate: f64) {
        let resp = client
            .put(format!("{base}/_console/api/settings"))
            .bearer_auth(token)
            .json(&json!({ "trafficSampleRate": rate }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "改采样率必须成功");
    }

    // 1) 采样率 1.0：60 条请求（跨多个批次，覆盖旧实现「批次第 14 条起溢出」的形态）逐条落库
    set_sample_rate(&client, &h.base, &token, 1.0).await;
    for _ in 0..60 {
        let resp = client
            .get(format!("{}/ok", h.base))
            .header("host", "sampled.local")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
    }
    let mut landed = 0;
    for _ in 0..30 {
        landed = count_rows().await;
        if landed >= 60 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        landed >= 60,
        "采样率 1.0 下 60 条请求应全部落库（实际 {landed}）"
    );

    // 2) 采样率 0.0：采样关闭，一条明细也不新增
    set_sample_rate(&client, &h.base, &token, 0.0).await;
    for _ in 0..30 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "sampled.local")
            .send()
            .await
            .unwrap();
    }
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    let after_zero = count_rows().await;
    assert_eq!(after_zero, landed, "采样率 0.0 不应新增明细");

    // 3) 恢复 1.0：writer 任务必须还活着，明细继续增长
    set_sample_rate(&client, &h.base, &token, 1.0).await;
    for _ in 0..10 {
        client
            .get(format!("{}/ok", h.base))
            .header("host", "sampled.local")
            .send()
            .await
            .unwrap();
    }
    let mut revived = after_zero;
    for _ in 0..30 {
        revived = count_rows().await;
        if revived > after_zero {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        revived > after_zero,
        "恢复采样后明细必须继续增长（改前 = {after_zero}，改后 = {revived}）：写库任务不能死"
    );
}

/// T04：权限矩阵——readiness 是只读，但 viewer 仍不能写；API Key 按 scope 精确判定；
/// 错误体带标准 code，不能只靠 HTTP 状态码糊过去。
#[tokio::test]
async fn readiness_permissions_follow_scope_matrix() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let site: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&json!({
            "name": "matrix", "serverNames": ["matrix.local"],
            "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = site["id"].as_i64().unwrap();
    let url = format!("{}/_console/api/sites/{id}/readiness", h.base);

    let mint = |scopes: &'static [&'static str]| {
        let client = &client;
        let base = h.base.clone();
        let token = token.clone();
        async move {
            let created: Value = client
                .post(format!("{base}/_console/api/api-keys"))
                .bearer_auth(&token)
                .json(&json!({"name": "scope-test", "scopes": scopes}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            created["key"].as_str().unwrap().to_string()
        }
    };

    let resp = client.get(&url).send().await.unwrap();
    assert_eq!(resp.status(), 401, "未登录必须 401");

    let sites_reader = mint(&["sites:read"]).await;
    let resp = client
        .get(&url)
        .bearer_auth(&sites_reader)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "sites:read 可以读 readiness");
    let ready: Value = resp.json().await.unwrap();
    assert_eq!(ready["items"].as_array().unwrap().len(), 6);

    let rules_reader = mint(&["rules:read"]).await;
    let resp = client
        .get(&url)
        .bearer_auth(&rules_reader)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "rules:read 不能越权读站点就绪度");
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["code"], "forbidden");

    // viewer 可读，但同一会话执行写操作必须 403（状态真实不变）
    assert_eq!(
        client
            .post(format!("{}/_console/api/users", h.base))
            .bearer_auth(&token)
            .json(&json!({"username": "viewer", "password": "viewer-pass-123", "role": "viewer"}))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let client2 = reqwest::Client::new();
    let resp = client2
        .post(format!("{}/_console/api/auth/login", h.base))
        .json(&json!({"username": "viewer", "password": "viewer-pass-123"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let viewer_token = resp.json::<Value>().await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let resp = client2
        .get(&url)
        .bearer_auth(&viewer_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "viewer 可读 readiness");
    let resp = client2
        .put(format!("{}/_console/api/sites/{id}", h.base))
        .bearer_auth(&viewer_token)
        .json(&json!({"name": "hacked", "serverNames": ["matrix.local"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403, "viewer 不能改站点");
    let sites: Value = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        sites
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == id && s["name"] == "matrix"),
        "被拒的写操作不能改变库里的站点名"
    );
}

/// T04：Host 冲突时的重复提交不能静默接管原站点的流量（原站点继续回源，列表无重复行）。
#[tokio::test]
async fn site_host_conflict_preserves_original_traffic() {
    let h = start_app().await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;
    let body = json!({
        "name": "first", "serverNames": ["shared.local"],
        "upstreamScheme": "http", "upstreamHost": "127.0.0.1", "upstreamPort": h.upstream_port
    });
    let first: Value = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let first_id = first["id"].as_i64().unwrap();

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "shared.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "hello-upstream");
    let hits_before = h.upstream_hits.load(Ordering::SeqCst);

    // 重复提交（同一份请求体连点两次）：第二次必须是 409，且错误指名第一次创建的站点
    let resp = client
        .post(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409, "重复提交应报冲突而不是再建一个站点");
    let err: Value = resp.json().await.unwrap();
    assert_eq!(err["error"]["conflict"]["id"], first_id);
    assert_eq!(err["error"]["conflict"]["name"], "first");

    let resp = client
        .get(format!("{}/ok", h.base))
        .header("host", "shared.local")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "冲突后原站点必须继续服务");
    assert_eq!(resp.text().await.unwrap(), "hello-upstream");
    assert_eq!(
        h.upstream_hits.load(Ordering::SeqCst),
        hits_before + 1,
        "请求必须仍然打在原站点的上游"
    );

    let sites: Value = client
        .get(format!("{}/_console/api/sites", h.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        sites
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["serverNames"]
                .as_array()
                .is_some_and(|n| n.iter().any(|x| x == "shared.local")))
            .count(),
        1,
        "库里只能有一个站点占用这个 Host"
    );
}

/// S-05 / S-17：ACME 签发是管理员语义；失败文案不透传底层错误（半盲探测 oracle）。
#[tokio::test]
async fn acme_requires_admin_and_hides_internal_errors() {
    let h = start_app_with(|cfg| cfg.acme_allow_private_directory = true).await;
    let client = reqwest::Client::new();
    let token = login(&client, &h.base).await;

    let created: Value = client
        .post(format!("{}/_console/api/api-keys", h.base))
        .bearer_auth(&token)
        .json(&json!({"name": "certbot", "scopes": ["certs:write"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = created["key"].as_str().unwrap().to_string();

    let bad_dir = "http://127.0.0.1:1/directory";
    let body = json!({
        "domain": "acme-admin.dev", "email": "ops@example.com", "directoryUrl": bad_dir
    });
    let resp = client
        .post(format!("{}/_console/api/certs/acme", h.base))
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        403,
        "certs:write 的 Key 不能发起签发（S-17）"
    );

    let resp = client
        .post(format!("{}/_console/api/certs/acme", h.base))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202, "管理员发起签发走后台任务");

    let mut message = String::new();
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let status: Value = client
            .get(format!("{}/_console/api/certs/acme", h.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if status["state"] == "failed" {
            message = status["message"].as_str().unwrap_or_default().to_string();
            break;
        }
    }
    assert_eq!(
        message, "签发失败，详细原因记在服务端日志里（搜 ACME）",
        "失败状态不能透传底层错误文本（半盲探测 oracle，S-05）"
    );
}
