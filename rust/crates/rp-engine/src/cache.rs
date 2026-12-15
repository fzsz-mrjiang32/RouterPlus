//! CDN 响应缓存（数据面）。
//!
//! 与旧 NestJS `response-cache.ts` / `cache-key.ts` 语义对齐，但运行在 Rust 引擎进程内：
//! - 缓存资格判定（安全底线）先于一切策略：只有匿名 GET、无 `Authorization`/`Cookie`、
//!   请求未声明 `no-store`/`no-cache`、响应 200 且无 `Set-Cookie`、非流式 content-type、
//!   无（或按策略可放宽的）`Vary`、响应体非空且不超过上限，才允许读写缓存；
//! - 缓存键：站点级默认 `siteId|METHOD|path?query`；命中 `cache_rule` 时按规则生成
//!   `siteId|METHOD|policyPath[|lang=xx]`，查询策略支持 `all` / `ignore` / `allowlist`；
//! - `varyMode=accept-language` 只放宽「Vary 恰好仅含 accept-language」的响应，
//!   并把主语言标签纳入键，其余 Vary 维度仍一律不缓存；
//! - `staleSeconds` 采用「过期后最多回一次 stale」：过期但在宽限期内命中时返回旧内容并
//!   删除条目，下一次请求必然回源，不引入绕过规则/WAF 的后台抓取；
//! - 容量有界：条目数上限 + 单条 body 上限，超限按 LRU 淘汰并计数；内存统计不落库。
//!
//! 安全底线是硬约束：策略只影响键与 TTL，**不放宽任何缓存资格判断**。

use bytes::Bytes;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_MAX_ENTRIES: usize = 200;
pub const DEFAULT_MAX_BODY_BYTES: usize = 512 * 1024;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ─────────────────────────── 缓存规则 ───────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueryMode {
    All,
    Ignore,
    Allowlist,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaryMode {
    Strict,
    AcceptLanguage,
}

pub fn normalize_query_mode(v: &str) -> QueryMode {
    match v.trim().to_ascii_lowercase().as_str() {
        "ignore" => QueryMode::Ignore,
        "allowlist" => QueryMode::Allowlist,
        _ => QueryMode::All,
    }
}

pub fn normalize_vary_mode(v: &str) -> VaryMode {
    match v.trim().to_ascii_lowercase().as_str() {
        "accept-language" => VaryMode::AcceptLanguage,
        _ => VaryMode::Strict,
    }
}

/// 解析 allowlist 参数名（去空、去重，保持首次出现顺序）。
pub fn parse_allowlist(v: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in v.split(',') {
        let name = part.trim();
        if !name.is_empty() && !out.iter().any(|x| x == name) {
            out.push(name.to_string());
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct CacheRuleCfg {
    pub id: String,
    /// 空串 = 全局规则（旧库 `site_id` 为 NOT NULL，空串即无站点限定）
    pub site_id: String,
    pub path_prefix: String,
    pub ttl_seconds: i64,
    pub query_mode: QueryMode,
    pub query_allow: Vec<String>,
    pub vary_mode: VaryMode,
    pub stale_seconds: i64,
    pub priority: i64,
    pub created_at: i64,
}

#[derive(Clone, Default)]
pub struct CacheRuleTable {
    rules: Vec<CacheRuleCfg>,
}

impl CacheRuleTable {
    pub fn build(rows: &[Value]) -> Self {
        let mut rules: Vec<CacheRuleCfg> = rows
            .iter()
            .filter(|r| r.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true))
            .map(|r| {
                let prefix = r.get("pathPrefix").and_then(|v| v.as_str()).unwrap_or("/").trim().to_string();
                CacheRuleCfg {
                    id: r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    site_id: r.get("siteId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
                    path_prefix: if prefix.is_empty() { "/".to_string() } else { prefix },
                    ttl_seconds: r.get("ttlSeconds").and_then(|v| v.as_i64()).unwrap_or(60).clamp(1, 86_400),
                    query_mode: normalize_query_mode(r.get("queryMode").and_then(|v| v.as_str()).unwrap_or("all")),
                    query_allow: parse_allowlist(r.get("queryAllow").and_then(|v| v.as_str()).unwrap_or("")),
                    vary_mode: normalize_vary_mode(r.get("varyMode").and_then(|v| v.as_str()).unwrap_or("strict")),
                    stale_seconds: r.get("staleSeconds").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 3600),
                    priority: r.get("priority").and_then(|v| v.as_i64()).unwrap_or(0),
                    created_at: r.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0),
                }
            })
            .collect();
        // priority 大者优先；同优先级按创建时间早者优先（与旧后端 orderBy 一致）
        rules.sort_by(|a, b| b.priority.cmp(&a.priority).then(a.created_at.cmp(&b.created_at)));
        CacheRuleTable { rules }
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 匹配站点/路径前缀，取 priority 最高的一条；`site_id` 为空串时只匹配全局规则。
    pub fn find(&self, site_id: &str, path: &str) -> Option<&CacheRuleCfg> {
        self.rules.iter().find(|r| {
            (r.site_id.is_empty() || r.site_id == site_id) && path.starts_with(r.path_prefix.as_str())
        })
    }
}

// ─────────────────────────── 策略化缓存键 ───────────────────────────

/// 规范化 accept-language：只保留主语言标签（`zh-CN,zh;q=0.9` → `zh-cn`），
/// 避免 q 权重差异产生多份缓存；最多 32 字符。
pub fn normalize_accept_language(v: &str) -> String {
    let first = v.split(',').next().unwrap_or("");
    let tag = first.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    tag.chars().take(32).collect()
}

/// Vary 头是否「只含 accept-language」——出现第二个变体维度（`*`、accept-encoding 等）
/// 就返回 false：键里只带了语言，其余维度被忽略会串号。
pub fn vary_is_accept_language_only(vary: &str) -> bool {
    let tokens: Vec<String> = vary
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    tokens.len() == 1 && tokens[0] == "accept-language"
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 按查询策略生成 `path[?query]`。
/// - `all`：保留完整查询串；
/// - `ignore`：丢弃全部查询参数；
/// - `allowlist`：只保留指定参数（按原始 `name=value` 对排序，避免顺序差异产生多份缓存）。
pub fn policy_path(path_only: &str, query: &str, mode: QueryMode, allow: &[String]) -> String {
    let q = query.strip_prefix('?').unwrap_or(query);
    if q.is_empty() {
        return path_only.to_string();
    }
    match mode {
        QueryMode::Ignore => path_only.to_string(),
        QueryMode::All => format!("{path_only}?{q}"),
        QueryMode::Allowlist => {
            if allow.is_empty() {
                return path_only.to_string();
            }
            let mut kept: Vec<&str> = Vec::new();
            for pair in q.split('&') {
                if pair.is_empty() {
                    continue;
                }
                let name = match pair.find('=') {
                    Some(i) => &pair[..i],
                    None => pair,
                };
                let name = percent_decode(name);
                if allow.iter().any(|a| a == &name) {
                    kept.push(pair);
                }
            }
            kept.sort_unstable();
            if kept.is_empty() {
                path_only.to_string()
            } else {
                format!("{path_only}?{}", kept.join("&"))
            }
        }
    }
}

fn site_part(site_id: &str) -> &str {
    let s = site_id.trim();
    if s.is_empty() {
        "default"
    } else {
        s
    }
}

/// 站点级默认键：`siteId|METHOD|path[?query]`。
pub fn default_cache_key(site_id: &str, method: &str, path_only: &str, query: &str) -> String {
    let q = query.strip_prefix('?').unwrap_or(query);
    let tail = if q.is_empty() {
        path_only.to_string()
    } else {
        format!("{path_only}?{q}")
    };
    format!("{}|{}|{}", site_part(site_id), method.to_ascii_uppercase(), tail)
}

/// 规则化键：`siteId|METHOD|policyPath[|lang=xx]`。
pub fn policy_cache_key(
    site_id: &str,
    method: &str,
    path_only: &str,
    query: &str,
    query_mode: QueryMode,
    query_allow: &[String],
    vary_mode: VaryMode,
    accept_language: &str,
) -> String {
    let base = format!(
        "{}|{}|{}",
        site_part(site_id),
        method.to_ascii_uppercase(),
        policy_path(path_only, query, query_mode, query_allow)
    );
    if vary_mode == VaryMode::AcceptLanguage {
        let lang = normalize_accept_language(accept_language);
        if !lang.is_empty() {
            return format!("{base}|lang={lang}");
        }
    }
    base
}

// ─────────────────────────── 缓存资格（安全底线） ───────────────────────────

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// 请求是否携带凭证（带凭证一律不进缓存：宁可少命中，不可串号）。
pub fn has_credentials(headers: &HeaderMap) -> bool {
    for name in ["authorization", "cookie", "proxy-authorization"] {
        if headers
            .get_all(name)
            .iter()
            .any(|v| v.as_bytes().iter().any(|b| !b.is_ascii_whitespace()))
        {
            return true;
        }
    }
    false
}

/// 请求是否显式要求不使用缓存（`no-store` / `no-cache` / `Pragma: no-cache`）。
pub fn forbids_cache(headers: &HeaderMap) -> bool {
    let cc = header_str(headers, "cache-control").unwrap_or("").to_ascii_lowercase();
    if cc.split(',').any(|t| {
        let t = t.trim();
        t == "no-store" || t == "no-cache" || t.starts_with("no-store=") || t.starts_with("no-cache=")
    }) {
        return true;
    }
    let pragma = header_str(headers, "pragma").unwrap_or("").to_ascii_lowercase();
    pragma.split(',').any(|t| t.trim() == "no-cache")
}

/// 请求是否允许进入缓存流程：只缓存匿名 GET。
pub fn request_cache_allowed(method: &str, headers: &HeaderMap) -> bool {
    method.eq_ignore_ascii_case("GET") && !has_credentials(headers) && !forbids_cache(headers)
}

/// 响应是否可缓存（不含 body 体积判断）。
/// `vary_mode=AcceptLanguage` 只放宽「Vary 恰好仅含 accept-language」。
pub fn response_cacheable(status: u16, headers: &HeaderMap, vary_mode: VaryMode) -> bool {
    if status != 200 {
        return false;
    }
    if headers.get_all("set-cookie").iter().any(|v| !v.is_empty()) {
        return false;
    }
    let ct = header_str(headers, "content-type").unwrap_or("").to_ascii_lowercase();
    if ct.contains("event-stream") || ct.contains("octet-stream") || ct.contains("stream") {
        return false;
    }
    let vary_values: Vec<String> = headers
        .get_all("vary")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .collect();
    let vary = vary_values.join(",");
    if !vary.trim().is_empty() {
        let relaxable = vary_mode == VaryMode::AcceptLanguage && vary_is_accept_language_only(&vary);
        if !relaxable {
            return false;
        }
    }
    true
}

// ─────────────────────────── 响应缓存 ───────────────────────────

#[derive(Clone)]
pub struct CacheEntry {
    pub key: String,
    pub site_id: String,
    pub status: u16,
    /// 已剔除逐跳头与 `content-length` / `x-cache` 的响应头
    pub headers: Vec<(HeaderName, HeaderValue)>,
    pub body: Bytes,
    pub stored_at_ms: i64,
    pub expires_at_ms: i64,
    pub stale_until_ms: Option<i64>,
    pub hit_count: u64,
    pub last_hit_at_ms: Option<i64>,
    lru_tick: u64,
}

impl CacheEntry {
    /// 供数据面写入缓存使用；TTL / 宽限期 / 时间戳由 `ResponseCache::set` 计算。
    pub fn new(
        key: String,
        site_id: String,
        status: u16,
        headers: Vec<(HeaderName, HeaderValue)>,
        body: Bytes,
    ) -> Self {
        CacheEntry {
            key,
            site_id,
            status,
            headers,
            body,
            stored_at_ms: 0,
            expires_at_ms: 0,
            stale_until_ms: None,
            hit_count: 0,
            last_hit_at_ms: None,
            lru_tick: 0,
        }
    }
}

pub struct CacheHit {
    pub entry: CacheEntry,
    pub stale: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CacheStats {
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub current_entries: usize,
    pub current_bytes: usize,
    pub stale_hits: u64,
}

impl CacheStats {
    pub fn to_json(&self) -> Value {
        json!({
            "hits": self.hits,
            "misses": self.misses,
            "evictions": self.evictions,
            "currentEntries": self.current_entries,
            "currentBytes": self.current_bytes,
            "staleHits": self.stale_hits,
        })
    }
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, CacheEntry>,
    hits: u64,
    misses: u64,
    evictions: u64,
    stale_hits: u64,
    tick: u64,
}

pub struct ResponseCache {
    max_entries: usize,
    max_body_bytes: usize,
    inner: Mutex<Inner>,
}

impl ResponseCache {
    pub fn new(max_entries: usize, max_body_bytes: usize) -> Self {
        ResponseCache {
            max_entries: max_entries.max(1),
            max_body_bytes: max_body_bytes.max(1),
            inner: Mutex::new(Inner::default()),
        }
    }

    pub fn max_body_bytes(&self) -> usize {
        self.max_body_bytes
    }

    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.entries.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 命中且未过期返回 `stale=false`；过期但仍在宽限期内返回 `stale=true` 并删除条目，
    /// 让下一次请求回源；过期且无宽限期按未命中处理。
    pub fn get(&self, key: &str, now_ms: i64) -> Option<CacheHit> {
        let mut g = self.inner.lock().ok()?;
        let (expired, stale_until) = match g.entries.get(key) {
            Some(e) => (e.expires_at_ms <= now_ms, e.stale_until_ms),
            None => {
                g.misses += 1;
                return None;
            }
        };
        if expired {
            if let Some(until) = stale_until {
                if now_ms < until {
                    g.stale_hits += 1;
                    let mut e = g.entries.remove(key)?;
                    e.hit_count += 1;
                    e.last_hit_at_ms = Some(now_ms);
                    return Some(CacheHit { entry: e, stale: true });
                }
            }
            g.entries.remove(key);
            g.misses += 1;
            return None;
        }
        g.tick += 1;
        let tick = g.tick;
        g.hits += 1;
        let e = g.entries.get_mut(key)?;
        e.hit_count += 1;
        e.last_hit_at_ms = Some(now_ms);
        e.lru_tick = tick;
        Some(CacheHit { entry: e.clone(), stale: false })
    }

    /// 写入条目；`ttl_seconds <= 0`、空 body 或超过单条上限直接忽略。
    pub fn set(&self, mut entry: CacheEntry, ttl_seconds: i64, stale_seconds: i64, now_ms: i64) {
        if ttl_seconds <= 0 || entry.body.is_empty() || entry.body.len() > self.max_body_bytes {
            return;
        }
        let Ok(mut g) = self.inner.lock() else { return };
        if entry.stored_at_ms <= 0 {
            entry.stored_at_ms = now_ms;
        }
        entry.expires_at_ms = entry.stored_at_ms + ttl_seconds * 1000;
        entry.stale_until_ms = if stale_seconds > 0 {
            Some(entry.expires_at_ms + stale_seconds * 1000)
        } else {
            None
        };
        entry.hit_count = 0;
        entry.last_hit_at_ms = None;
        g.tick += 1;
        entry.lru_tick = g.tick;
        g.entries.insert(entry.key.clone(), entry);
        while g.entries.len() > self.max_entries {
            let Some(oldest_key) = g
                .entries
                .iter()
                .min_by_key(|(_, e)| e.lru_tick)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            g.entries.remove(&oldest_key);
            g.evictions += 1;
        }
    }

    /// 手动清除：`url` 子串匹配优先；否则按站点前缀 `siteId|`；都不传 = 全量。
    /// 返回清除条数。
    pub fn purge(&self, site_id: Option<&str>, url: Option<&str>) -> usize {
        let Ok(mut g) = self.inner.lock() else { return 0 };
        if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
            let before = g.entries.len();
            g.entries.retain(|k, _| !k.contains(u));
            return before - g.entries.len();
        }
        if let Some(s) = site_id.map(str::trim).filter(|s| !s.is_empty()) {
            let prefix = format!("{s}|");
            let before = g.entries.len();
            g.entries.retain(|k, _| !k.starts_with(&prefix));
            return before - g.entries.len();
        }
        let n = g.entries.len();
        g.entries.clear();
        n
    }

    pub fn stats(&self) -> CacheStats {
        let Ok(g) = self.inner.lock() else { return CacheStats::default() };
        let bytes: usize = g.entries.values().map(|e| e.body.len()).sum();
        CacheStats {
            hits: g.hits,
            misses: g.misses,
            evictions: g.evictions,
            current_entries: g.entries.len(),
            current_bytes: bytes,
            stale_hits: g.stale_hits,
        }
    }

    /// 当前条目预览（按最近使用倒序，不含 body）。
    pub fn list(&self, limit: usize) -> Vec<Value> {
        let Ok(g) = self.inner.lock() else { return Vec::new() };
        let mut entries: Vec<&CacheEntry> = g.entries.values().collect();
        entries.sort_by(|a, b| b.lru_tick.cmp(&a.lru_tick));
        entries
            .into_iter()
            .take(limit)
            .map(|e| {
                json!({
                    "key": e.key,
                    "siteId": if e.site_id.is_empty() { Value::Null } else { json!(e.site_id) },
                    "status": e.status,
                    "sizeBytes": e.body.len(),
                    "storedAt": e.stored_at_ms,
                    "expiresAt": e.expires_at_ms,
                    "hitCount": e.hit_count,
                    "lastHitAt": e.last_hit_at_ms,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    fn entry(key: &str, site: &str, body: &str) -> CacheEntry {
        CacheEntry {
            key: key.into(),
            site_id: site.into(),
            status: 200,
            headers: vec![(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static("text/plain"),
            )],
            body: Bytes::from(body.to_string()),
            stored_at_ms: 0,
            expires_at_ms: 0,
            stale_until_ms: None,
            hit_count: 0,
            last_hit_at_ms: None,
            lru_tick: 0,
        }
    }

    #[test]
    fn rule_matching_priority_and_scope() {
        let rows = vec![
            json!({"id":"g","siteId":"","pathPrefix":"/","enabled":true,"ttlSeconds":60,"priority":1,"createdAt":1}),
            json!({"id":"s","siteId":"s1","pathPrefix":"/api","enabled":true,"ttlSeconds":30,"priority":5,"createdAt":2}),
            json!({"id":"off","siteId":"s1","pathPrefix":"/api","enabled":false,"ttlSeconds":10,"priority":99}),
            json!({"id":"other","siteId":"s2","pathPrefix":"/api","enabled":true,"ttlSeconds":10,"priority":50}),
        ];
        let t = CacheRuleTable::build(&rows);
        assert_eq!(t.len(), 3, "停用规则不参与匹配");
        assert_eq!(t.find("s1", "/api/users").unwrap().id, "s");
        assert_eq!(t.find("s1", "/index").unwrap().id, "g", "路径不匹配站点规则时回退全局");
        assert_eq!(t.find("s2", "/api/x").unwrap().id, "other");
        assert_eq!(t.find("s3", "/api/x").unwrap().id, "g");
    }

    #[test]
    fn query_mode_keys() {
        let allow = parse_allowlist("page, size,page");
        assert_eq!(allow, vec!["page".to_string(), "size".to_string()]);

        let all = default_cache_key("s1", "get", "/a", "b=2&a=1");
        assert_eq!(all, "s1|GET|/a?b=2&a=1");
        assert_eq!(default_cache_key("", "GET", "/a", ""), "default|GET|/a");

        assert_eq!(policy_path("/a", "b=2&a=1", QueryMode::Ignore, &[]), "/a");
        assert_eq!(policy_path("/a", "b=2&a=1", QueryMode::All, &[]), "/a?b=2&a=1");
        assert_eq!(
            policy_path("/a", "b=2&page=3&a=1", QueryMode::Allowlist, &allow),
            "/a?page=3"
        );
        // 顺序不同但参数集合相同 → 同一个键
        assert_eq!(
            policy_path("/a", "size=1&page=2", QueryMode::Allowlist, &allow),
            policy_path("/a", "page=2&size=1", QueryMode::Allowlist, &allow)
        );
        // 参数名可被 URL 编码
        assert_eq!(
            policy_path("/a", "na%6De=1&x=2", QueryMode::Allowlist, &["name".to_string()]),
            "/a?na%6De=1"
        );
        assert_eq!(policy_path("/a", "x=1", QueryMode::Allowlist, &allow), "/a");
    }

    #[test]
    fn vary_policy_and_language_key() {
        assert!(vary_is_accept_language_only("Accept-Language"));
        assert!(vary_is_accept_language_only(" accept-language "));
        assert!(!vary_is_accept_language_only("accept-language, accept-encoding"));
        assert!(!vary_is_accept_language_only("*"));
        assert!(!vary_is_accept_language_only(""));

        assert_eq!(normalize_accept_language("zh-CN,zh;q=0.9"), "zh-cn");
        assert_eq!(normalize_accept_language(""), "");

        let key = policy_cache_key(
            "s1",
            "GET",
            "/p",
            "",
            QueryMode::All,
            &[],
            VaryMode::AcceptLanguage,
            "zh-CN,zh;q=0.9",
        );
        assert_eq!(key, "s1|GET|/p|lang=zh-cn");
        // strict 不带语言后缀
        let strict = policy_cache_key("s1", "GET", "/p", "", QueryMode::All, &[], VaryMode::Strict, "zh-CN");
        assert_eq!(strict, "s1|GET|/p");
    }

    #[test]
    fn request_safety_credentials_and_no_store() {
        assert!(request_cache_allowed("GET", &headers(&[])));
        assert!(!request_cache_allowed("POST", &headers(&[])));
        assert!(!request_cache_allowed("GET", &headers(&[("authorization", "Bearer x")])));
        assert!(!request_cache_allowed("GET", &headers(&[("cookie", "sid=1")])));
        assert!(!request_cache_allowed("GET", &headers(&[("proxy-authorization", "Basic x")])));
        assert!(!request_cache_allowed("GET", &headers(&[("cache-control", "no-store")])));
        assert!(!request_cache_allowed("GET", &headers(&[("cache-control", "max-age=0, no-cache")])));
        assert!(!request_cache_allowed("GET", &headers(&[("pragma", "no-cache")])));
        assert!(request_cache_allowed("GET", &headers(&[("cache-control", "max-age=60")])));
    }

    #[test]
    fn response_cacheability_rules() {
        let ok = headers(&[("content-type", "text/html")]);
        assert!(response_cacheable(200, &ok, VaryMode::Strict));
        assert!(!response_cacheable(404, &ok, VaryMode::Strict));
        assert!(!response_cacheable(302, &ok, VaryMode::Strict));
        assert!(!response_cacheable(200, &headers(&[("set-cookie", "a=1")]), VaryMode::Strict));
        assert!(!response_cacheable(200, &headers(&[("content-type", "text/event-stream")]), VaryMode::Strict));
        assert!(!response_cacheable(200, &headers(&[("content-type", "application/octet-stream")]), VaryMode::Strict));
        assert!(!response_cacheable(200, &headers(&[("vary", "accept-encoding")]), VaryMode::Strict));
        // accept-language 策略只放宽「仅 accept-language」
        let al = headers(&[("vary", "accept-language")]);
        assert!(!response_cacheable(200, &al, VaryMode::Strict));
        assert!(response_cacheable(200, &al, VaryMode::AcceptLanguage));
        let multi = headers(&[("vary", "accept-language, accept-encoding")]);
        assert!(!response_cacheable(200, &multi, VaryMode::AcceptLanguage));
        let star = headers(&[("vary", "*")]);
        assert!(!response_cacheable(200, &star, VaryMode::AcceptLanguage));
    }

    #[test]
    fn hit_miss_expiry_stale_and_stats() {
        let c = ResponseCache::new(8, 1024);
        c.set(entry("k", "s1", "v1"), 10, 0, 1_000);
        let hit = c.get("k", 2_000).expect("未过期应命中");
        assert!(!hit.stale);
        assert_eq!(hit.entry.body, Bytes::from_static(b"v1"));
        assert_eq!(hit.entry.hit_count, 1);

        // 过期且无宽限期 → 未命中并删除
        assert!(c.get("k", 12_000).is_none());
        assert_eq!(c.len(), 0);
        let s = c.stats();
        assert_eq!(s.hits, 1);
        assert_eq!(s.misses, 1);

        // stale-while-revalidate：过期后宽限期内命中一次 STALE 并删除
        c.set(entry("k", "s1", "old"), 10, 30, 20_000);
        let stale = c.get("k", 31_000).expect("宽限期内应返回 stale");
        assert!(stale.stale);
        assert_eq!(stale.entry.body, Bytes::from_static(b"old"));
        assert!(c.get("k", 31_001).is_none(), "stale 只回一次，下一次必须回源");
        let s = c.stats();
        assert_eq!(s.stale_hits, 1);
        assert_eq!(s.hits, 1, "stale 不污染 hits");
        assert_eq!(s.misses, 2);
    }

    #[test]
    fn lru_eviction_and_body_limit() {
        let c = ResponseCache::new(2, 8);
        c.set(entry("a", "s", "1"), 60, 0, 1_000);
        c.set(entry("b", "s", "2"), 60, 0, 1_000);
        // 访问 a 刷新 LRU，b 应被淘汰
        assert!(c.get("a", 1_001).is_some());
        c.set(entry("c", "s", "3"), 60, 0, 1_002);
        assert_eq!(c.len(), 2);
        assert!(c.get("b", 1_003).is_none());
        assert!(c.get("a", 1_004).is_some());
        assert_eq!(c.stats().evictions, 1);

        // 超过单条上限不缓存
        c.set(entry("big", "s", "123456789"), 60, 0, 1_005);
        assert!(c.get("big", 1_006).is_none());
        // ttl <= 0 不缓存
        c.set(entry("zero", "s", "x"), 0, 0, 1_007);
        assert!(c.get("zero", 1_008).is_none());
    }

    #[test]
    fn purge_variants() {
        let c = ResponseCache::new(16, 1024);
        for (k, site) in [("s1|GET|/a", "s1"), ("s1|GET|/b", "s1"), ("s2|GET|/a", "s2")] {
            c.set(entry(k, site, "x"), 60, 0, 1_000);
        }
        assert_eq!(c.purge(None, Some("/a")), 2, "URL 子串清除");
        c.set(entry("s1|GET|/a", "s1", "x"), 60, 0, 1_000);
        c.set(entry("s2|GET|/a", "s2", "x"), 60, 0, 1_000);
        assert_eq!(c.purge(Some("s1"), None), 2, "按站点前缀清除");
        assert_eq!(c.purge(None, None), 1, "全量清除");
        assert_eq!(c.len(), 0);
    }
}
