use crate::PanelState;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct AuthUser(pub String);

pub fn hash_password(salt: &str, password: &str) -> String {
    let mut h = Sha256::new();
    h.update(salt.as_bytes());
    h.update(b":");
    h.update(password.as_bytes());
    hex::encode(h.finalize())
}

pub fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn extract_token(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(t) = v.strip_prefix("Bearer ") {
            let t = t.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    if let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie.split(';') {
            let part = part.trim();
            if let Some(v) = part.strip_prefix("rp_token=") {
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn unauthorized(msg: &str) -> Response {
    (StatusCode::UNAUTHORIZED, Json(json!({"ok": false, "error": msg}))).into_response()
}

/// 除登录/健康检查外的所有 /api 路由都要过这里：校验会话（会话存 sqlite，多副本天然一致）
pub async fn require_auth(State(st): State<Arc<PanelState>>, mut req: Request, next: Next) -> Response {
    let Some(token) = extract_token(req.headers()) else {
        return unauthorized("未登录");
    };
    match st.rpc.call_ok("session.verify", json!({"token": token})).await {
        Ok(v) => {
            let user = v.get("username").and_then(|x| x.as_str()).unwrap_or("admin").to_string();
            req.extensions_mut().insert(AuthUser(user));
            next.run(req).await
        }
        Err(e) => unauthorized(&format!("会话无效：{e}")),
    }
}
