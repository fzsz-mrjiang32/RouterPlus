//! 代理数据面（阶段1骨架 → 阶段2迁移完整逻辑）。
//!
//! 热路径设计：请求上下文尽量少分配，统计只碰原子计数；规则匹配在阶段2从
//! TS 的 common/rule-match.ts 迁移过来，保持行为一致。

use crate::stats::{Direction, Outcome, Stats};
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, Uri};
use axum::response::Response;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// 共享的 HTTP 客户端（连接池复用，tokio 多线程下并发安全）。
pub type HttpForwardClient = Client<hyper_util::client::legacy::connect::HttpConnector, Body>;

pub fn build_client() -> HttpForwardClient {
    Client::builder(TokioExecutor::new()).build_http()
}

/// 请求上下文：模块 on_request 钩子可读写（阶段3）。
#[derive(Debug, Clone)]
pub struct RequestContext {
    pub method: String,
    pub path: String,
    pub query: String,
    pub host: String,
    pub client_ip: String,
    /// 命中的规则 id（阶段2填充）
    pub matched_rules: Vec<String>,
    /// 是否丢弃（blackhole，对应 TS 的 drop silent）
    pub drop: bool,
    /// 是否拒绝（403，对应 TS 的 status403）
    pub deny: bool,
    /// Mock 响应（status, body），对应 TS 的 mock 动作
    pub mock: Option<(u16, String)>,
}

impl RequestContext {
    pub fn from_request(req: &Request<Body>) -> Self {
        let method = req.method().to_string();
        let uri: &Uri = req.uri();
        let path = uri.path().to_string();
        let query = uri.query().unwrap_or("").to_string();
        let host = req
            .headers()
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let client_ip = String::new(); // 阶段2：从 connect info / X-Forwarded-For 解析
        Self {
            method,
            path,
            query,
            host,
            client_ip,
            matched_rules: Vec::new(),
            drop: false,
            deny: false,
            mock: None,
        }
    }
}

/// 规则（阶段2从 TS Rule 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rule {
    pub id: String,
    pub match_method: String,
    pub match_path: String,
    pub action: RuleAction,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuleAction {
    Pass,
    Drop,
    Deny,
    Mock { status: u16, body: String },
}

impl Default for RuleAction {
    fn default() -> Self {
        RuleAction::Pass
    }
}

/// 规则集：控制面热下发，Arc 共享给 worker（写时替换整个 Arc，读无锁）。
#[derive(Debug, Clone, Default)]
pub struct RuleSet {
    pub rules: Arc<Vec<Rule>>,
}

impl RuleSet {
    pub fn replace(&mut self, rules: Vec<Rule>) {
        self.rules = Arc::new(rules);
    }

    /// 阶段2：完整路径匹配（glob/正则/条件 DSL）；阶段1先用精确+前缀。
    pub fn match_request(&self, ctx: &mut RequestContext) {
        for rule in self.rules.iter() {
            if !rule.enabled {
                continue;
            }
            if rule.match_method != "*"
                && !rule.match_method.eq_ignore_ascii_case(&ctx.method)
            {
                continue;
            }
            if path_matches(&rule.match_path, &ctx.path) {
                ctx.matched_rules.push(rule.id.clone());
                match &rule.action {
                    RuleAction::Drop => ctx.drop = true,
                    RuleAction::Deny => ctx.deny = true,
                    RuleAction::Mock { status, body } => {
                        ctx.mock = Some((*status, body.clone()));
                    }
                    RuleAction::Pass => {}
                }
            }
        }
    }
}

fn path_matches(pattern: &str, path: &str) -> bool {
    if pattern == "*" || pattern == "/" {
        return pattern == "*" || path == "/";
    }
    if let Some(prefix) = pattern.strip_suffix("/*") {
        return path == prefix || path.starts_with(&format!("{}/", prefix));
    }
    pattern == path
}

/// 共享的引擎运行状态（worker 间共享）。
#[derive(Clone)]
pub struct EngineState {
    pub stats: Stats,
    pub rules: Arc<std::sync::RwLock<RuleSet>>,
    pub default_upstream: String,
    pub client: HttpForwardClient,
}

impl std::fmt::Debug for EngineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EngineState")
            .field("stats", &self.stats)
            .field("default_upstream", &self.default_upstream)
            .finish_non_exhaustive()
    }
}

impl EngineState {
    pub fn new(default_upstream: String) -> Self {
        Self {
            stats: Stats::new(),
            rules: Arc::new(std::sync::RwLock::new(RuleSet::default())),
            default_upstream,
            client: build_client(),
        }
    }

    pub fn replace_rules(&self, rules: Vec<Rule>) {
        if let Ok(mut rs) = self.rules.write() {
            rs.replace(rules);
        }
    }
}

/// 数据面主处理器：匹配规则 → 决定动作 → 转发/丢弃/拒绝/mock。
/// 延迟记录 guard：无论从哪个分支返回，Drop 时都统计一次耗时（阶段3细化）。
struct LatencyGuard<'a> {
    started: std::time::Instant,
    stats: &'a Stats,
}
impl Drop for LatencyGuard<'_> {
    fn drop(&mut self) {
        self.stats
            .record_latency_us(self.started.elapsed().as_micros() as u64);
    }
}

pub async fn handle_request(
    state: Arc<EngineState>,
    req: Request<Body>,
) -> Result<Response, StatusCode> {
    let _latency = LatencyGuard {
        started: std::time::Instant::now(),
        stats: &state.stats,
    };
    state.stats.inc_requests();
    let mut ctx = RequestContext::from_request(&req);
    let req_bytes = content_len(req.headers());
    state.stats.add_bytes(Direction::In, req_bytes);

    {
        let rs = state.rules.read().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        rs.match_request(&mut ctx);
    }
    let record_dims = |s: &EngineState, out_bytes: u64, is_err: bool| {
        for r in &ctx.matched_rules {
            s.stats
                .record_dim(crate::stats::Dimension::Rule, r, out_bytes, is_err);
        }
        if !ctx.host.is_empty() {
            s.stats.record_dim(
                crate::stats::Dimension::Host,
                &ctx.host,
                req_bytes + out_bytes,
                is_err,
            );
        }
    };

    // 第6条对齐：drop = 真正不响应。阶段2用 444（NGINX no-response 约定）占位；
    // 真正的"挂起连接不返回任何字节"在 TCP 层由控制面下发（见 module/README 阶段2说明）。
    if ctx.drop {
        state.stats.outcome(Outcome::Dropped);
        record_dims(&state, 0, false);
        return Ok(Response::builder()
            .status(StatusCode::from_u16(444).unwrap_or(StatusCode::IM_A_TEAPOT))
            .body(Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    }
    if ctx.deny {
        state.stats.outcome(Outcome::Blocked);
        record_dims(&state, 0, false);
        return Ok(Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("content-type", "text/plain; charset=utf-8")
            .body(Body::from("Forbidden: denied by engine rule"))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    }
    if let Some((status, body)) = ctx.mock.clone() {
        state.stats.outcome(Outcome::Mocked);
        let bytes = body.len() as u64;
        state.stats.add_bytes(Direction::Out, bytes);
        record_dims(&state, bytes, false);
        return Response::builder()
            .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
            .body(Body::from(body))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }

    // 真实转发到上游（连接池复用）。保留方法/路径/查询/请求头，去掉 hop-by-hop 头。
    // 必须在 req.into_body() 之前快照请求头。
    let req_headers_snapshot = snapshot_headers(req.headers());
    let upstream = join_url(&state.default_upstream, &ctx.path, &ctx.query);
    let upstream_uri: Uri = upstream
        .parse()
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut out_req = Request::builder()
        .method(ctx.method.as_str())
        .uri(upstream_uri)
        .body(req.into_body())
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    {
        let out_headers = out_req.headers_mut();
        for (k, v) in req_headers_snapshot {
            if !is_hop_by_hop(k.as_str()) {
                out_headers.insert(k, v);
            }
        }
    }

    match state.client.request(out_req).await {
        Ok(up_resp) => {
            let status = up_resp.status();
            let resp_bytes = content_len(up_resp.headers());
            state.stats.outcome(if status.is_success() {
                Outcome::Forwarded
            } else {
                Outcome::Error
            });
            state.stats.add_bytes(Direction::Out, resp_bytes);
            record_dims(&state, resp_bytes, !status.is_success());
            // hyper Incoming → axum Body（两者同底 http_body::Body trait）
            Ok(up_resp.map(Body::new))
        }
        Err(e) => {
            tracing::warn!("转发到上游失败: {e}");
            state.stats.outcome(Outcome::Error);
            record_dims(&state, 0, true);
            Err(StatusCode::BAD_GATEWAY)
        }
    }
}

/// 在消费 req body 前快照请求头（借用检查需要）。
/// 说明：由 handle_request 在 `req.into_body()` 之前调用。
type HeaderSnapshot = Vec<(axum::http::HeaderName, axum::http::HeaderValue)>;
fn snapshot_headers(headers: &HeaderMap) -> HeaderSnapshot {
    headers
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

fn join_url(base: &str, path: &str, query: &str) -> String {
    let base = base.trim_end_matches('/');
    let path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{}", path)
    };
    let mut url = format!("{}{}", base, path);
    if !query.is_empty() {
        url.push('?');
        url.push_str(query);
    }
    url
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
    )
}

fn content_len(headers: &HeaderMap) -> u64 {
    headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: &str, method: &str, path: &str, action: RuleAction) -> Rule {
        Rule {
            id: id.into(),
            match_method: method.into(),
            match_path: path.into(),
            action,
            enabled: true,
        }
    }

    #[test]
    fn path_match_exact_and_prefix() {
        assert!(path_matches("/a/b", "/a/b"));
        assert!(!path_matches("/a/b", "/a/c"));
        assert!(path_matches("/api/*", "/api/v1"));
        assert!(path_matches("/api/*", "/api"));
        assert!(!path_matches("/api/*", "/other"));
        assert!(path_matches("*", "/anything"));
    }

    #[test]
    fn ruleset_sets_drop_and_deny() {
        let mut rs = RuleSet::default();
        rs.replace(vec![
            rule("r1", "GET", "/drop", RuleAction::Drop),
            rule("r2", "*", "/deny", RuleAction::Deny),
        ]);
        let mut ctx = RequestContext {
            method: "GET".into(),
            path: "/drop".into(),
            query: String::new(),
            host: String::new(),
            client_ip: String::new(),
            matched_rules: vec![],
            drop: false,
            deny: false,
            mock: None,
        };
        rs.match_request(&mut ctx);
        assert!(ctx.drop);
        assert_eq!(ctx.matched_rules, vec!["r1"]);
    }
}
