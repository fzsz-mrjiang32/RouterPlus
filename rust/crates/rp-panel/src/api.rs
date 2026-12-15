use crate::auth::{extract_token, hash_password, AuthUser};
use crate::PanelState;
use axum::body::Body;
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn bad(msg: impl Into<String>) -> Self {
        ApiError { status: StatusCode::BAD_REQUEST, message: msg.into() }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        ApiError { status: StatusCode::NOT_FOUND, message: msg.into() }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        ApiError { status: StatusCode::INTERNAL_SERVER_ERROR, message: msg.into() }
    }
}

impl From<String> for ApiError {
    fn from(s: String) -> Self {
        ApiError::bad(s)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"ok": false, "error": self.message}))).into_response()
    }
}

pub type ApiResult = Result<Json<Value>, ApiError>;

async fn engine_get(st: &PanelState, path: &str) -> Result<Value, String> {
    let url = format!("{}{}", st.engine_url.trim_end_matches('/'), path);
    http_json(st, Method::GET, &url, None).await
}

async fn http_json(st: &PanelState, method: Method, url: &str, body: Option<Value>) -> Result<Value, String> {
    let mut builder = Request::builder().method(method).uri(url);
    let payload = match body {
        Some(v) => {
            builder = builder.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let req = builder.body(payload).map_err(|e| format!("构造请求失败：{e}"))?;
    let resp = st.client.request(req).await.map_err(|e| format!("请求失败：{e}"))?;
    let status = resp.status();
    let bytes = resp.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
    if !status.is_success() {
        return Err(format!("HTTP {}：{}", status.as_u16(), String::from_utf8_lossy(&bytes)));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("解析响应失败：{e}"))
}

// ─────────────────────────── 健康检查与登录 ───────────────────────────

pub async fn health(State(st): State<Arc<PanelState>>) -> Json<Value> {
    let sqlite = match st.rpc.call_ok("health", Value::Null).await {
        Ok(v) => json!({"ok": true, "detail": v}),
        Err(e) => json!({"ok": false, "error": e}),
    };
    let engine = match engine_get(&st, "/health").await {
        Ok(v) => json!({"ok": true, "detail": v}),
        Err(e) => json!({"ok": false, "error": e}),
    };
    let static_ok = tokio::net::TcpStream::connect(st.static_addr.clone()).await.is_ok();
    Json(json!({
        "ok": sqlite["ok"] == true && engine["ok"] == true,
        "service": "panel",
        "version": env!("CARGO_PKG_VERSION"),
        "sqlite": sqlite,
        "engine": engine,
        "static": {"ok": static_ok, "addr": st.static_addr},
    }))
}

pub async fn login(State(st): State<Arc<PanelState>>, Json(body): Json<Value>) -> ApiResult {
    let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("admin").to_string();
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if password.is_empty() {
        return Err(ApiError::bad("缺少口令"));
    }
    let user = st
        .rpc
        .call_ok("auth.user", json!({"username": username}))
        .await
        .map_err(|_| ApiError { status: StatusCode::UNAUTHORIZED, message: "用户名或口令错误".into() })?;
    let salt = user.get("salt").and_then(|v| v.as_str()).unwrap_or("");
    let hash = user.get("hash").and_then(|v| v.as_str()).unwrap_or("");
    if hash_password(salt, &password) != hash {
        return Err(ApiError { status: StatusCode::UNAUTHORIZED, message: "用户名或口令错误".into() });
    }
    let session = st
        .rpc
        .call_ok("session.create", json!({"username": username, "ttl_secs": 7 * 86400}))
        .await
        .map_err(ApiError::internal)?;
    let _ = st
        .rpc
        .call_ok(
            "audit.add",
            json!({"action": "auth.login", "target": username, "operator": username, "source_ip": ""}),
        )
        .await;
    let token = session.get("token").cloned().unwrap_or(Value::Null);
    Ok(Json(json!({"ok": true, "token": token, "username": username, "expiresAt": session.get("expiresAt")})))
}

pub async fn logout(State(st): State<Arc<PanelState>>, headers: HeaderMap) -> ApiResult {
    if let Some(t) = extract_token(&headers) {
        let _ = st.rpc.call_ok("session.delete", json!({"token": t})).await;
    }
    Ok(Json(json!({"ok": true})))
}

pub async fn me(req: Request) -> ApiResult {
    let user = req.extensions().get::<AuthUser>().map(|u| u.0.clone()).unwrap_or_else(|| "admin".into());
    Ok(Json(json!({"ok": true, "username": user})))
}

// ─────────────────────────── 封禁（一键封禁 / 段封禁） ───────────────────────────

pub async fn list_bans(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let active_only = q.get("active").map(|v| v != "0" && v != "false").unwrap_or(true);
    let list = st
        .rpc
        .call_ok("ban.list", json!({"active_only": active_only}))
        .await
        .map_err(ApiError::internal)?;
    let engine = engine_get(&st, "/bans").await.unwrap_or(Value::Null);
    Ok(Json(json!({"ok": true, "items": list.get("items").cloned().unwrap_or(json!([])), "engine": engine})))
}

/// 一键封禁：单目标或 targets 数组；`prefix` 提供时把单 IP 转成 CIDR 段封禁。
/// 落库在 sqlite 服务完成，engine 通过事件订阅在毫秒级把新段写入内存表 + nftables。
pub async fn add_ban(State(st): State<Arc<PanelState>>, req: Request) -> ApiResult {
    let operator = req.extensions().get::<AuthUser>().map(|u| u.0.clone()).unwrap_or_else(|| "admin".into());
    let body: Value = serde_json::from_slice(
        &http_body_util::BodyExt::collect(req.into_body()).await.map_err(|e| ApiError::bad(e.to_string()))?.to_bytes(),
    )
    .map_err(|e| ApiError::bad(format!("请求体不是合法 JSON：{e}")))?;

    let reason = body.get("reason").and_then(|v| v.as_str()).unwrap_or("手动封禁").to_string();
    let ttl = body.get("ttl_secs").and_then(|v| v.as_i64());
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("drop").to_string();
    let kernel = body.get("kernel").and_then(|v| v.as_bool());

    let mut params = json!({
        "reason": reason,
        "source": body.get("source").and_then(|v| v.as_str()).unwrap_or("manual"),
        "method": method,
        "created_by": operator,
    });
    if let Some(t) = ttl {
        params["ttl_secs"] = json!(t);
    }
    if let Some(k) = kernel {
        params["kernel"] = json!(k);
    }

    // 段封禁快捷方式：{target:"1.2.3.4", prefix:24} 或 {start, end}
    let mut target = body.get("target").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if target.is_empty() {
        if let (Some(s), Some(e)) = (
            body.get("start").and_then(|v| v.as_str()),
            body.get("end").and_then(|v| v.as_str()),
        ) {
            target = format!("{s}-{e}");
        }
    }
    if let Some(prefix) = body.get("prefix").and_then(|v| v.as_u64()) {
        if target.is_empty() || target.contains('/') {
            return Err(ApiError::bad("prefix 需要配合单个 IP 使用"));
        }
        target = format!("{target}/{prefix}");
    }

    let result = if let Some(targets) = body.get("targets").and_then(|v| v.as_array()) {
        let list: Vec<String> = targets.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
        if list.is_empty() {
            return Err(ApiError::bad("targets 为空"));
        }
        params["targets"] = json!(list);
        st.rpc.call_ok("ban.add_many", params).await.map_err(ApiError::internal)?
    } else {
        if target.is_empty() {
            return Err(ApiError::bad("缺少 target（或 targets / start+end）"));
        }
        params["target"] = json!(target);
        st.rpc.call_ok("ban.add", params).await.map_err(ApiError::bad)?
    };

    let _ = st
        .rpc
        .call_ok(
            "audit.add",
            json!({"action": "ban.add", "target": target, "operator": operator, "detail": result}),
        )
        .await;
    Ok(Json(json!({"ok": true, "result": result})))
}

pub async fn delete_ban(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let mut params = json!({});
    if let Some(id) = q.get("id") {
        params["id"] = json!(id);
    } else if let Some(t) = q.get("target") {
        params["target"] = json!(t);
    } else {
        return Err(ApiError::bad("缺少 id 或 target"));
    }
    let res = st.rpc.call_ok("ban.remove", params).await.map_err(ApiError::internal)?;
    let _ = st
        .rpc
        .call_ok("audit.add", json!({"action": "ban.remove", "target": q.get("target").cloned().unwrap_or_default(), "operator": "admin"}))
        .await;
    Ok(Json(json!({"ok": true, "result": res})))
}

pub async fn check_ip(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let ip = q.get("ip").ok_or_else(|| ApiError::bad("缺少 ip"))?;
    let res = st.rpc.call_ok("ban.check", json!({"ip": ip})).await.map_err(ApiError::bad)?;
    Ok(Json(json!({"ok": true, "result": res})))
}

// ─────────────────────────── 白名单 ───────────────────────────

pub async fn list_whitelist(State(st): State<Arc<PanelState>>) -> ApiResult {
    let res = st.rpc.call_ok("whitelist.list", Value::Null).await.map_err(ApiError::internal)?;
    Ok(Json(json!({"ok": true, "items": res.get("items").cloned().unwrap_or(json!([]))})))
}

pub async fn add_whitelist(State(st): State<Arc<PanelState>>, Json(body): Json<Value>) -> ApiResult {
    let res = st
        .rpc
        .call_ok("whitelist.add", json!({"target": body.get("target"), "note": body.get("note").unwrap_or(&json!(""))}))
        .await
        .map_err(ApiError::bad)?;
    Ok(Json(json!({"ok": true, "result": res})))
}

pub async fn delete_whitelist(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let target = q.get("target").ok_or_else(|| ApiError::bad("缺少 target"))?;
    let res = st.rpc.call_ok("whitelist.remove", json!({"target": target})).await.map_err(ApiError::internal)?;
    Ok(Json(json!({"ok": true, "result": res})))
}

// ─────────────────────────── 站点 / 规则 / WAF ───────────────────────────

macro_rules! crud {
    ($list_fn:ident, $upsert_fn:ident, $delete_fn:ident, $list_method:expr, $upsert_method:expr, $delete_method:expr) => {
        pub async fn $list_fn(State(st): State<Arc<PanelState>>) -> ApiResult {
            let res = st.rpc.call_ok($list_method, Value::Null).await.map_err(ApiError::internal)?;
            Ok(Json(json!({"ok": true, "items": res.get("items").cloned().unwrap_or(json!([]))})))
        }
        pub async fn $upsert_fn(State(st): State<Arc<PanelState>>, Json(body): Json<Value>) -> ApiResult {
            let res = st.rpc.call_ok($upsert_method, body).await.map_err(ApiError::bad)?;
            Ok(Json(json!({"ok": true, "item": res})))
        }
        pub async fn $delete_fn(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
            let id = q.get("id").ok_or_else(|| ApiError::bad("缺少 id"))?;
            let res = st.rpc.call_ok($delete_method, json!({"id": id})).await.map_err(ApiError::internal)?;
            Ok(Json(json!({"ok": true, "result": res})))
        }
    };
}

crud!(list_sites, upsert_site, delete_site, "site.list", "site.upsert", "site.delete");
crud!(list_rules, upsert_rule, delete_rule, "rule.list", "rule.upsert", "rule.delete");
crud!(list_waf, upsert_waf, delete_waf, "waf.list", "waf.upsert", "waf.delete");

// ─────────────────────────── 统计 / 状态 / 审计 ───────────────────────────

pub async fn overview(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let minutes = q.get("minutes").and_then(|v| v.parse::<i64>().ok()).unwrap_or(60);
    let traffic = st.rpc.call_ok("traffic.stats", json!({"minutes": minutes})).await.map_err(ApiError::internal)?;
    let engine = engine_get(&st, "/status").await.unwrap_or(Value::Null);
    Ok(Json(json!({"ok": true, "traffic": traffic, "engine": engine})))
}

pub async fn engine_status(State(st): State<Arc<PanelState>>) -> ApiResult {
    let engine = engine_get(&st, "/status").await.map_err(ApiError::internal)?;
    Ok(Json(json!({"ok": true, "engine": engine})))
}

pub async fn list_audit(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let limit = q.get("limit").and_then(|v| v.parse::<i64>().ok()).unwrap_or(50);
    let res = st.rpc.call_ok("audit.list", json!({"limit": limit})).await.map_err(ApiError::internal)?;
    Ok(Json(json!({"ok": true, "items": res.get("items").cloned().unwrap_or(json!([]))})))
}

// ─────────────────────────── 静态资源反代 ───────────────────────────

/// 非 /api 请求转给 static_file_service：面板只做 API，静态资源由独立进程托管，
/// 这样前端发版/清缓存不需要重启 API 进程。
pub async fn proxy_static(st: &PanelState, req: Request) -> Response {
    let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let url = format!("{}{}", st.static_url.trim_end_matches('/'), pq);
    let method = req.method().clone();
    let mut builder = Request::builder().method(method).uri(&url);
    for h in ["if-none-match", "if-modified-since", "accept"] {
        if let Some(v) = req.headers().get(h) {
            builder = builder.header(h, v);
        }
    }
    let upstream_req = match builder.body(Body::empty()) {
        Ok(r) => r,
        Err(_) => return (StatusCode::BAD_GATEWAY, "静态服务地址非法").into_response(),
    };
    let resp = match st.client.request(upstream_req).await {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("静态服务不可达：{e}")).into_response(),
    };
    let status = resp.status();
    let (parts, body) = resp.into_parts();
    let bytes = match body.collect().await {
        Ok(b) => b.to_bytes(),
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("读取静态资源失败：{e}")).into_response(),
    };
    let mut out = Response::builder().status(status);
    for (name, value) in parts.headers.iter() {
        let n = name.as_str();
        if n == "content-type" || n == "cache-control" || n == "etag" || n == "last-modified" || n == "content-length" {
            out = out.header(name.clone(), value.clone());
        }
    }
    out.body(Body::from(bytes)).unwrap_or_else(|_| Response::new(Body::empty()))
}
