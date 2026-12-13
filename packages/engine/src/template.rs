//! 模板变量解析（`{{name}}`），对齐 NestJS `common/rewrite/variables.ts`。
//!
//! 白名单驱动，**绝不 eval**。支持的根：
//! `clientIp` / `method` / `path` / `host` / `query[.key]` / `req.header.<name>` /
//! `local.<name>` / `now` / `uuid` / `user.<field>`。
//!
//! 与 TS 的关键约束保持一致：
//! - 单值截断 8KB，替换次数上限 64，超出部分原样保留（绝不无限展开）；
//! - 未知变量替换为空串，永不报错；
//! - `__proto__` / `constructor` / `prototype` 片段一律丢弃。
//!
//! 差异说明：TS 侧还支持 `resp.header.*` / `resp.body.*` / `resp.body.<path>`，
//! 这些只在响应阶段有意义；请求阶段解析为空串（与"未命中"同义）。

use std::collections::BTreeMap;

const MAX_REPLACEMENTS: usize = 64;
const MAX_VALUE_CHARS: usize = 8 * 1024;

/// 模板求值上下文（请求阶段）。
#[derive(Debug, Clone)]
pub struct TemplateCtx<'a> {
    pub client_ip: &'a str,
    pub method: &'a str,
    /// 归一化路径（无前后斜杠）
    pub path: &'a str,
    pub host: &'a str,
    /// 原始 query 串（不含 `?`）
    pub query: &'a str,
    /// 请求头（小写 key）
    pub req_headers: &'a BTreeMap<String, String>,
    /// `{{local.*}}` 变量表
    pub vars: &'a BTreeMap<String, String>,
    /// 身份信息（`{{user.accountKey}}` 等），可选
    pub user: Option<&'a BTreeMap<String, String>>,
}

fn has_forbidden_segment(name: &str) -> bool {
    name.split('.').any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "__proto__" | "constructor" | "prototype"
        )
    })
}

fn clamp(mut s: String) -> String {
    if s.chars().count() > MAX_VALUE_CHARS {
        s = s.chars().take(MAX_VALUE_CHARS).collect();
    }
    s
}

/// 解析单个变量名；未知/危险变量返回空串。
pub fn resolve_var(name: &str, ctx: &TemplateCtx<'_>) -> String {
    if name.is_empty() || has_forbidden_segment(name) {
        return String::new();
    }
    match name {
        "clientIp" => return ctx.client_ip.to_string(),
        "method" => return ctx.method.to_string(),
        "path" => return ctx.path.to_string(),
        "host" => return ctx.host.to_string(),
        "now" => return now_iso8601(),
        "uuid" => return uuid_v4(),
        _ => {}
    }
    if let Some(rest) = name.strip_prefix("query.") {
        return clamp(query_value(ctx.query, rest));
    }
    if name == "query" {
        return clamp(ctx.query.to_string());
    }
    if let Some(rest) = name.strip_prefix("req.header.") {
        let key = rest.to_ascii_lowercase();
        return ctx.req_headers.get(&key).cloned().unwrap_or_default();
    }
    if let Some(rest) = name.strip_prefix("local.") {
        return ctx.vars.get(rest).cloned().unwrap_or_default();
    }
    if let Some(rest) = name.strip_prefix("user.") {
        return ctx
            .user
            .and_then(|u| u.get(rest).cloned())
            .unwrap_or_default();
    }
    String::new()
}

/// 替换模板中所有 `{{var}}`。
pub fn resolve_template(tpl: &str, ctx: &TemplateCtx<'_>) -> String {
    if tpl.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(tpl.len());
    let bytes = tpl.as_bytes();
    let mut cursor = 0usize;
    let mut count = 0usize;
    while cursor < bytes.len() && count < MAX_REPLACEMENTS {
        let Some(rel) = tpl[cursor..].find("{{") else {
            out.push_str(&tpl[cursor..]);
            return out;
        };
        let start = cursor + rel;
        out.push_str(&tpl[cursor..start]);
        let after = &tpl[start + 2..];
        let Some(rel_end) = after.find("}}") else {
            out.push_str("{{");
            out.push_str(after);
            return out;
        };
        let name = after[..rel_end].trim();
        out.push_str(&clamp(resolve_var(name, ctx)));
        cursor = start + 2 + rel_end + 2;
        count += 1;
    }
    if cursor < bytes.len() {
        out.push_str(&tpl[cursor..]);
    }
    out
}

/// 从 query 串取单个参数（对齐 URLSearchParams.get：同名取第一个，值做 percent-decode）。
fn query_value(query: &str, key: &str) -> String {
    if query.is_empty() || key.is_empty() {
        return String::new();
    }
    for pair in query.split('&') {
        let (k, v) = match pair.split_once('=') {
            Some(kv) => kv,
            None => (pair, ""),
        };
        if percent_decode(k) == key {
            return percent_decode(v);
        }
    }
    String::new()
}

/// 极简 percent-decode（%XX → 字节，`+` 不转空格——与 URLSearchParams 的 path 口径有差异，
/// 但模板取值只用于头/URL 拼接，保持可预测更重要）。
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// ISO8601（UTC，秒精度）。不引入 chrono：模板里 `now` 主要用于日志/追踪标记。
fn now_iso8601() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, mo, d, h, mi, s) = civil_from_unix(secs as i64);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

/// unix 秒 → 公历（Howard Hinnant 的 civil_from_days 算法）。
fn civil_from_unix(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, mi, s) = ((rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d, h, mi, s)
}

/// UUID v4（随机，RFC 4122 格式）。
fn uuid_v4() -> String {
    use rand::RngCore;
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: Vec<String> = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        h[0..4].concat(),
        h[4..6].concat(),
        h[6..8].concat(),
        h[8..10].concat(),
        h[10..16].concat()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx<'a>(headers: &'a BTreeMap<String, String>, vars: &'a BTreeMap<String, String>) -> TemplateCtx<'a> {
        TemplateCtx {
            client_ip: "1.2.3.4",
            method: "GET",
            path: "api/users",
            host: "example.com",
            query: "id=42&tag=a%20b",
            req_headers: headers,
            vars,
            user: None,
        }
    }

    #[test]
    fn resolves_whitelisted_roots() {
        let mut h = BTreeMap::new();
        h.insert("user-agent".to_string(), "curl/8".to_string());
        let mut v = BTreeMap::new();
        v.insert("tenant".to_string(), "acme".to_string());
        let c = ctx(&h, &v);
        assert_eq!(resolve_template("{{method}} {{path}}", &c), "GET api/users");
        assert_eq!(resolve_template("{{clientIp}}", &c), "1.2.3.4");
        assert_eq!(resolve_template("{{query.id}}", &c), "42");
        assert_eq!(resolve_template("{{query.tag}}", &c), "a b");
        assert_eq!(resolve_template("{{req.header.User-Agent}}", &c), "curl/8");
        assert_eq!(resolve_template("{{local.tenant}}", &c), "acme");
    }

    #[test]
    fn unknown_and_forbidden_become_empty() {
        let h = BTreeMap::new();
        let v = BTreeMap::new();
        let c = ctx(&h, &v);
        assert_eq!(resolve_template("[{{nope}}]", &c), "[]");
        assert_eq!(resolve_template("[{{__proto__.x}}]", &c), "[]");
        assert_eq!(resolve_template("[{{constructor}}]", &c), "[]");
    }

    #[test]
    fn unclosed_braces_are_preserved() {
        let h = BTreeMap::new();
        let v = BTreeMap::new();
        let c = ctx(&h, &v);
        assert_eq!(resolve_template("a{{method", &c), "a{{method");
    }

    #[test]
    fn replacement_count_is_capped() {
        let h = BTreeMap::new();
        let v = BTreeMap::new();
        let c = ctx(&h, &v);
        let tpl = "{{method}}".repeat(100);
        let out = resolve_template(&tpl, &c);
        // 64 次替换后剩余原文保留
        assert_eq!(out.matches("GET").count(), 64);
        assert!(out.contains("{{method}}"));
    }

    #[test]
    fn now_and_uuid_have_expected_shape() {
        let h = BTreeMap::new();
        let v = BTreeMap::new();
        let c = ctx(&h, &v);
        let now = resolve_template("{{now}}", &c);
        assert!(now.ends_with('Z') && now.len() == 20, "now = {now}");
        let id = resolve_template("{{uuid}}", &c);
        assert_eq!(id.len(), 36);
        assert_eq!(id.as_bytes()[14], b'4', "应为 v4: {id}");
    }
}
