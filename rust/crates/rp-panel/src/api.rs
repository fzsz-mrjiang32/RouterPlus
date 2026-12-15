use crate::auth::{extract_token, hash_password, AuthUser};
use crate::PanelState;
use axum::body::Body;
use axum::extract::{Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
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

/// 产品版本（编译期从 version.json 注入）。deploy/update 的版本校验读这里，
/// 必须与发布的 tag / versionCode 一致——不能用 CARGO_PKG_VERSION（那是 Rust workspace 版本）。
fn product_version() -> (String, i64) {
    #[derive(serde::Deserialize)]
    struct V { version: String, #[serde(default, rename = "versionCode")] version_code: i64 }
    match serde_json::from_str::<V>(include_str!("../../../../version.json")) {
        Ok(v) => (v.version, v.version_code),
        Err(_) => (env!("CARGO_PKG_VERSION").to_string(), 0),
    }
}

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
    let (version, version_code) = product_version();
    Json(json!({
        "ok": sqlite["ok"] == true && engine["ok"] == true,
        "service": "panel",
        "version": version,
        "versionCode": version_code,
        "engineVersion": env!("CARGO_PKG_VERSION"),
        "sqlite": sqlite,
        "engine": engine,
        "static": {"ok": static_ok, "addr": st.static_addr},
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_product_version_matches_version_json() {
        let (v, code) = product_version();
        // 与 version.json 顶层字段对齐；发版脚本同步更新该文件
        let doc: Value = serde_json::from_str(include_str!("../../../../version.json")).unwrap();
        assert_eq!(v, doc["version"].as_str().unwrap());
        assert_eq!(code, doc["versionCode"].as_i64().unwrap());
        assert!(code > 0, "versionCode 必须为正整型");
        assert!(!v.is_empty());
    }
}

/// 校验管理员口令：优先当前加盐哈希（面板启动时由 `admin.ensure` 写入），
/// 未显式配置 `admin_password` 时再回退旧库导入的 bcrypt 哈希。
///
/// 修复 401：旧实现「有 legacy bcrypt 就只认它」，导致迁移后按 `admin-password`
/// 文件或 `ADMIN_PASSWORD` 输入的口令被一律拒绝。
async fn verify_admin_password(st: &PanelState, username: &str, password: &str) -> bool {
    if let Ok(u) = st.rpc.call_ok("auth.user", json!({"username": username})).await {
        let salt = u.get("salt").and_then(|v| v.as_str()).unwrap_or("");
        let hash = u.get("hash").and_then(|v| v.as_str()).unwrap_or("");
        if !hash.is_empty() && hash_password(salt, password) == hash {
            return true;
        }
    }
    if username == "admin" && st.cfg.panel.admin_password.is_empty() {
        if let Ok(v) = st.rpc.call_ok("admin.hash", json!({})).await {
            if let Some(h) = v.get("passwordHash").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                if bcrypt::verify(password, h).unwrap_or(false) {
                    return true;
                }
            }
        }
    }
    false
}

pub async fn login(State(st): State<Arc<PanelState>>, Json(body): Json<Value>) -> ApiResult {
    let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("admin").to_string();
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if password.is_empty() {
        return Err(ApiError::bad("缺少口令"));
    }
    if !verify_admin_password(&st, &username, &password).await {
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

// ─────────────────────────── 证书（TLS 终止） ───────────────────────────

/// 列表不返回私钥：面板只需要元信息，私钥留在 sqlite 服务里由引擎拉取。
fn strip_key(mut item: Value) -> Value {
    if let Some(o) = item.as_object_mut() {
        o.remove("keyPem");
    }
    item
}

fn body_names(body: &Value, key: &str) -> Vec<String> {
    match body.get(key) {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect(),
        _ => Vec::new(),
    }
}

pub async fn list_certs(State(st): State<Arc<PanelState>>) -> ApiResult {
    let res = st.rpc.call_ok("cert.list", Value::Null).await.map_err(ApiError::internal)?;
    let items: Vec<Value> = res
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(strip_key)
        .collect();
    let engine = engine_get(&st, "/status").await.unwrap_or(Value::Null);
    Ok(Json(json!({"ok": true, "items": items, "engineTls": engine.get("tls").cloned().unwrap_or(Value::Null)})))
}

/// 生成自签证书并写入证书表：引擎收到 `config.changed` 后毫秒级热加载，无需重启。
pub async fn create_self_signed_cert(State(st): State<Arc<PanelState>>, req: Request) -> ApiResult {
    let operator = req.extensions().get::<AuthUser>().map(|u| u.0.clone()).unwrap_or_else(|| "admin".into());
    let body: Value = serde_json::from_slice(
        &http_body_util::BodyExt::collect(req.into_body()).await.map_err(|e| ApiError::bad(e.to_string()))?.to_bytes(),
    )
    .map_err(|e| ApiError::bad(format!("请求体不是合法 JSON：{e}")))?;
    let domain = body.get("domain").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_lowercase();
    if domain.is_empty() {
        return Err(ApiError::bad("缺少 domain（默认证书填 *）"));
    }
    let alt = body_names(&body, "altNames");
    let days = body.get("days").and_then(|v| v.as_i64()).unwrap_or(90);
    let generated = rp_core::tls::generate_self_signed(&domain, &alt, days).map_err(ApiError::bad)?;
    let alt_names: Vec<String> = generated.names.iter().filter(|n| *n != &domain).cloned().collect();
    let res = st
        .rpc
        .call_ok(
            "cert.upsert",
            json!({
                "domain": domain,
                "altNames": alt_names,
                "certPem": generated.cert_pem,
                "keyPem": generated.key_pem,
                "source": "self_signed",
                "expiresAt": generated.expires_at,
            }),
        )
        .await
        .map_err(ApiError::bad)?;
    let _ = st
        .rpc
        .call_ok(
            "audit.add",
            json!({"action": "cert.self_signed", "target": domain, "operator": operator, "detail": {"names": generated.names}}),
        )
        .await;
    Ok(Json(json!({"ok": true, "item": strip_key(res)})))
}

/// 上传已有证书（PEM 证书链 + 私钥）：先校验可解析且密钥匹配，再落库。
pub async fn upload_cert(State(st): State<Arc<PanelState>>, req: Request) -> ApiResult {
    let operator = req.extensions().get::<AuthUser>().map(|u| u.0.clone()).unwrap_or_else(|| "admin".into());
    let body: Value = serde_json::from_slice(
        &http_body_util::BodyExt::collect(req.into_body()).await.map_err(|e| ApiError::bad(e.to_string()))?.to_bytes(),
    )
    .map_err(|e| ApiError::bad(format!("请求体不是合法 JSON：{e}")))?;
    let cert_pem = body.get("certPem").and_then(|v| v.as_str()).ok_or_else(|| ApiError::bad("缺少 certPem"))?;
    let key_pem = body.get("keyPem").and_then(|v| v.as_str()).ok_or_else(|| ApiError::bad("缺少 keyPem"))?;
    rp_core::tls::build_certified_key(cert_pem, key_pem).map_err(ApiError::bad)?;
    let meta = rp_core::tls::parse_cert_pem(cert_pem).map_err(ApiError::bad)?;
    let domain = body
        .get("domain")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| meta.names.first().cloned())
        .ok_or_else(|| ApiError::bad("证书里没有可用域名，请显式提供 domain"))?;
    let alt_names = match body.get("altNames") {
        Some(_) => body_names(&body, "altNames"),
        None => meta.names.iter().filter(|n| **n != domain).cloned().collect(),
    };
    let res = st
        .rpc
        .call_ok(
            "cert.upsert",
            json!({
                "domain": domain,
                "altNames": alt_names,
                "certPem": cert_pem,
                "keyPem": key_pem,
                "source": "upload",
                "expiresAt": meta.expires_at,
            }),
        )
        .await
        .map_err(ApiError::bad)?;
    let _ = st
        .rpc
        .call_ok(
            "audit.add",
            json!({"action": "cert.upload", "target": domain, "operator": operator, "detail": {"chainLen": meta.chain_len}}),
        )
        .await;
    Ok(Json(json!({"ok": true, "item": strip_key(res)})))
}

pub async fn delete_cert(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let id = q.get("id").ok_or_else(|| ApiError::bad("缺少 id"))?;
    let res = st.rpc.call_ok("cert.delete", json!({"id": id})).await.map_err(ApiError::internal)?;
    let _ = st
        .rpc
        .call_ok("audit.add", json!({"action": "cert.delete", "target": id, "operator": "admin"}))
        .await;
    Ok(Json(json!({"ok": true, "result": res})))
}

// ─────────────────────────── 统计 / 状态 / 审计 ───────────────────────────

pub async fn overview(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let minutes = q.get("minutes").and_then(|v| v.parse::<i64>().ok()).unwrap_or(60);
    let traffic = st.rpc.call_ok("traffic.stats", json!({"minutes": minutes})).await.map_err(ApiError::internal)?;
    let engine = engine_get(&st, "/status").await.unwrap_or(Value::Null);
    Ok(Json(json!({"ok": true, "traffic": traffic, "engine": engine})))
}

/// 流量明细查询：支持 minutes/ip/siteId/status/blocked/keyword/limit/offset。
pub async fn traffic_logs(State(st): State<Arc<PanelState>>, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let mut p = json!({"minutes": q.get("minutes").and_then(|v| v.parse::<i64>().ok()).unwrap_or(60)});
    let obj = p.as_object_mut().unwrap();
    for (src, dst) in [
        ("ip", "ip"), ("siteId", "siteId"), ("keyword", "keyword"),
    ] {
        if let Some(v) = q.get(src).filter(|v| !v.is_empty()) {
            obj.insert(dst.into(), json!(v));
        }
    }
    if let Some(v) = q.get("status").and_then(|v| v.parse::<i64>().ok()) {
        obj.insert("status".into(), json!(v));
    }
    if let Some(v) = q.get("blocked").and_then(|v| v.parse::<bool>().ok()) {
        obj.insert("blocked".into(), json!(v));
    }
    if let Some(v) = q.get("limit").and_then(|v| v.parse::<i64>().ok()) {
        obj.insert("limit".into(), json!(v));
    }
    if let Some(v) = q.get("offset").and_then(|v| v.parse::<i64>().ok()) {
        obj.insert("offset".into(), json!(v));
    }
    let res = st.rpc.call_ok("traffic.logs", p).await.map_err(ApiError::internal)?;
    Ok(Json(json!({"ok": true, "items": res.get("items").cloned().unwrap_or(json!([])),
        "total": res.get("total").cloned().unwrap_or(json!(0))})))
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

// ─────────────────────────── 控制台兼容路由（无 /api 前缀） ───────────────────────────

/// 与旧 NestJS `/auth/login` 完全同形：HttpOnly cookie + 响应体 signKey。
pub async fn login_compat(State(st): State<Arc<PanelState>>, Json(body): Json<Value>) -> Response {
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("");
    if password.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false, "error": "缺少口令"}))).into_response();
    }
    // 当前加盐哈希优先；未显式配置口令时兼容旧库导入的 bcrypt 哈希（迁移后旧口令仍可用）
    if !verify_admin_password(&st, "admin", password).await {
        return (StatusCode::UNAUTHORIZED, Json(json!({"ok": false, "error": "用户名或口令错误"}))).into_response();
    }
    let ttl = 7 * 86400i64;
    let session = match st.rpc.call_ok("session.create", json!({"username": "admin", "ttl_secs": ttl})).await {
        Ok(v) => v,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"ok": false, "error": e}))).into_response(),
    };
    let token = session.get("token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let _ = st.rpc.call_ok("audit.add", json!({"action": "auth.login", "operator": "admin", "target": "admin"})).await;
    let mut headers = HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str(&format!("rp_token={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={ttl}")) {
        headers.insert(header::SET_COOKIE, v);
    }
    (
        headers,
        Json(json!({"ok": true, "signKey": crate::auth::random_hex(32), "expiresIn": ttl})),
    )
        .into_response()
}

pub async fn logout_compat(State(st): State<Arc<PanelState>>, headers: HeaderMap) -> Response {
    let _ = logout(State(st), headers).await;
    let mut out = HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str("rp_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0") {
        out.insert(header::SET_COOKIE, v);
    }
    (out, Json(json!({"ok": true}))).into_response()
}

pub async fn me_compat(req: Request) -> ApiResult {
    me(req).await
}

/// 文件上传等长尾端点：返回可解析响应，避免控制台因 404 整体不可用。
pub async fn compat_ok() -> Json<Value> {
    Json(json!({"ok": true, "items": [], "token": ""}))
}
