//! 请求头改写（v2.0.0-a7，对齐 NestJS `common/rewrite/header-rewrite.ts`）。
//!
//! 背景：`forwardToEngine` 在 NestJS 请求改写之前短路 return，所以切到 Rust 档位后
//! 改写规则静默失效。这里在数据面补上**确定性**的那部分能力：
//!
//! - `HeaderRewriteConfig` 的三种 mode：`FULL`（整体替换）/ `JSON_PATH`（点路径覆写）/
//!   `REGEX`（正则替换），外加通用 `remove` 删除列表；
//! - 头名大小写不敏感（内部统一小写存储）；
//! - 受保护头（`host`/`content-length`/`connection`/`transfer-encoding` 等）禁止改写，
//!   与 TS `isProtectedHeader` 口径一致；
//! - 任何异常都不打断转发（解析失败 → 原头透传），与 TS `try/catch` 吞异常同口径。
//!
//! 明确**不实现**（需要 JS 沙箱/模板引擎，由 server 侧回退保护兜底）：
//! - `rewriteSteps`（线性步骤，含 `script` 步）
//! - 请求体整体替换（`rewriteReqBody`）
//! - 响应头改写（`rewriteResHeaders`，需要响应侧钩子）
//!
//! 这些字段非空时，server 侧 `dataPlaneBlockers` 会判定"数据面无法完整承接"，
//! 自动回退稳定内核，不会静默失效。

use crate::template::{self, TemplateCtx};
use serde::Deserialize;
use std::collections::BTreeMap;

/// 改写方向（请求头 / 响应头）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Req,
    Res,
}

/// 正则改写配置
#[derive(Debug, Clone, Deserialize)]
pub struct RegexRewriteConfig {
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub flags: String,
    #[serde(default)]
    pub replacement: String,
}

/// 头改写配置（TS `HeaderRewriteConfig` 的镜像）
#[derive(Debug, Clone, Deserialize, Default)]
pub struct HeaderRewriteConfig {
    /// FULL / JSON_PATH / REGEX
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub full: Option<BTreeMap<String, String>>,
    /// TS 侧字段名是 `jsonPath`（camelCase），DB 里就是原样 JSON，必须按原名取
    #[serde(default, rename = "jsonPath")]
    pub json_path: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    pub regex: Option<RegexRewriteConfig>,
    #[serde(default)]
    pub remove: Option<Vec<String>>,
}

impl HeaderRewriteConfig {
    /// 从 DB 的 JSON 文本解析；空串/非法 JSON 返回 None（= 不改写）。
    pub fn parse(text: &str) -> Option<Self> {
        let t = text.trim();
        if t.is_empty() || t == "{}" || t == "null" {
            return None;
        }
        let cfg: HeaderRewriteConfig = serde_json::from_str(t).ok()?;
        if cfg.mode.is_empty() {
            return None;
        }
        Some(cfg)
    }

    /// 是否为「无实际效果」的配置（下发时可跳过，省一次解析）。
    pub fn is_noop(&self) -> bool {
        let has_body = self.full.as_ref().map(|m| !m.is_empty()).unwrap_or(false)
            || self.json_path.as_ref().map(|m| !m.is_empty()).unwrap_or(false)
            || self.regex.is_some()
            || self.remove.as_ref().map(|v| !v.is_empty()).unwrap_or(false);
        !has_body
    }
}

/// 受保护头（请求方向）：与 TS `PROTECTED_REQUEST_HEADERS` **逐字一致**。
/// 注意不能自行加码——多挡一个头就会和 NestJS 行为不一致（用户改了这里却没改那里）。
pub const PROTECTED_REQUEST_HEADERS: &[&str] =
    &["host", "content-length", "connection", "transfer-encoding"];

/// 受保护头（响应方向）：与 TS `PROTECTED_RESPONSE_HEADERS` 一致。
pub const PROTECTED_RESPONSE_HEADERS: &[&str] =
    &["content-encoding", "transfer-encoding", "connection", "content-length"];

/// 该头是否在保护名单（与 TS `isProtectedHeader(direction, name)` 同口径）。
pub fn is_protected_header(direction: Direction, name: &str) -> bool {
    let list = match direction {
        Direction::Req => PROTECTED_REQUEST_HEADERS,
        Direction::Res => PROTECTED_RESPONSE_HEADERS,
    };
    list.iter().any(|p| p.eq_ignore_ascii_case(name))
}

/// 请求头集合：小写 key → 值。
pub type HeaderMap = BTreeMap<String, String>;

/// 按配置改写请求头。异常/非法配置返回原集合（调用方无需再兜底）。
pub fn apply_header_rewrite(headers: &HeaderMap, cfg: &HeaderRewriteConfig) -> HeaderMap {
    let mut out = headers.clone();
    match cfg.mode.to_uppercase().as_str() {
        "FULL" => {
            if let Some(full) = &cfg.full {
                for (k, v) in full {
                    let key = k.to_ascii_lowercase();
                    if is_protected_header(Direction::Req, &key) || v.is_empty() {
                        continue;
                    }
                    out.insert(key, v.clone());
                }
            }
        }
        "JSON_PATH" => {
            if let (Some(target), Some(patch)) = (&cfg.target, &cfg.json_path) {
                let key = target.to_ascii_lowercase();
                if !is_protected_header(Direction::Req, &key) {
                    if let Some(cur) = out.get(&key) {
                        if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(cur) {
                            let mut changed = false;
                            for (path, val) in patch {
                                if apply_json_path(&mut parsed, path, val.clone()) {
                                    changed = true;
                                }
                            }
                            if changed {
                                if let Ok(s) = serde_json::to_string(&parsed) {
                                    out.insert(key, s);
                                }
                            }
                        }
                    }
                }
            }
        }
        "REGEX" => {
            if let (Some(target), Some(re)) = (&cfg.target, &cfg.regex) {
                let key = target.to_ascii_lowercase();
                if !is_protected_header(Direction::Req, &key) {
                    if let (Some(cur), Ok(compiled)) = (out.get(&key).cloned(), compile_regex(re)) {
                        out.insert(key, compiled.replace_all(&cur, re.replacement.as_str()).to_string());
                    }
                }
            }
        }
        _ => {}
    }
    if let Some(remove) = &cfg.remove {
        for name in remove {
            let key = name.to_ascii_lowercase();
            if is_protected_header(Direction::Req, &key) {
                continue;
            }
            out.remove(&key);
        }
    }
    out
}

/// 编译正则：flags 只认 `i`（与 TS safeRegExp 的可控范围一致），非法模式返回 None。
fn compile_regex(cfg: &RegexRewriteConfig) -> Result<regex::Regex, ()> {
    if cfg.pattern.is_empty() {
        return Err(());
    }
    let mut b = regex::RegexBuilder::new(&cfg.pattern);
    b.case_insensitive(cfg.flags.contains('i'));
    b.size_limit(1 << 20);
    b.build().map_err(|_| ())
}

/// 点路径覆写（`a.b.0.c`）：与 TS `applyObjectPatch` 同语义，路径不存在则不创建。
fn apply_json_path(root: &mut serde_json::Value, path: &str, value: serde_json::Value) -> bool {
    let parts: Vec<&str> = path.split('.').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return false;
    }
    let mut cur = root;
    for seg in &parts[..parts.len() - 1] {
        match cur {
            serde_json::Value::Object(map) => match map.get_mut(*seg) {
                Some(next) => cur = next,
                None => return false,
            },
            serde_json::Value::Array(arr) => match seg.parse::<usize>().ok().and_then(|i| arr.get_mut(i)) {
                Some(next) => cur = next,
                None => return false,
            },
            _ => return false,
        }
    }
    let last = parts[parts.len() - 1];
    match cur {
        serde_json::Value::Object(map) => {
            if map.contains_key(last) {
                map.insert(last.to_string(), value);
                true
            } else {
                false
            }
        }
        serde_json::Value::Array(arr) => match last.parse::<usize>() {
            Ok(i) if i < arr.len() => {
                arr[i] = value;
                true
            }
            _ => false,
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hm(pairs: &[(&str, &str)]) -> HeaderMap {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn full_mode_replaces_and_skips_protected() {
        let cfg = HeaderRewriteConfig::parse(
            r#"{"mode":"FULL","full":{"X-Trace":"abc","host":"evil.com","Content-Length":"0"}}"#,
        )
        .unwrap();
        let out = apply_header_rewrite(&hm(&[("host", "real.com"), ("x-old", "1")]), &cfg);
        assert_eq!(out.get("x-trace").map(String::as_str), Some("abc"));
        assert_eq!(out.get("host").map(String::as_str), Some("real.com"), "host 受保护不可改");
        assert!(out.get("content-length").is_none(), "受保护头不应被注入");
        assert_eq!(out.get("x-old").map(String::as_str), Some("1"), "未涉及的头保持原样");
    }

    #[test]
    fn regex_mode_replaces_in_target() {
        let cfg = HeaderRewriteConfig::parse(
            r#"{"mode":"REGEX","target":"X-Forwarded-For","regex":{"pattern":"1\\.2\\.3\\.4","replacement":"0.0.0.0"}}"#,
        )
        .unwrap();
        let out = apply_header_rewrite(&hm(&[("x-forwarded-for", "1.2.3.4, 9.9.9.9")]), &cfg);
        assert_eq!(out.get("x-forwarded-for").map(String::as_str), Some("0.0.0.0, 9.9.9.9"));
    }

    #[test]
    fn json_path_mode_patches_existing_key_only() {
        let cfg = HeaderRewriteConfig::parse(
            r#"{"mode":"JSON_PATH","target":"X-Meta","jsonPath":{"user.role":"admin","missing.k":"v"}}"#,
        )
        .unwrap();
        let out = apply_header_rewrite(&hm(&[("x-meta", r#"{"user":{"role":"guest"}}"#)]), &cfg);
        assert_eq!(
            out.get("x-meta").map(String::as_str),
            Some(r#"{"user":{"role":"admin"}}"#)
        );
    }

    #[test]
    fn remove_list_drops_headers_but_not_protected() {
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"FULL","remove":["X-Debug","host"]}"#).unwrap();
        let out = apply_header_rewrite(&hm(&[("x-debug", "1"), ("host", "a.com")]), &cfg);
        assert!(out.get("x-debug").is_none());
        assert_eq!(out.get("host").map(String::as_str), Some("a.com"));
    }

    #[test]
    fn invalid_config_is_noop() {
        assert!(HeaderRewriteConfig::parse("").is_none());
        assert!(HeaderRewriteConfig::parse("{}").is_none());
        assert!(HeaderRewriteConfig::parse("not json").is_none());
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"REGEX","target":"x","regex":{"pattern":"("}}"#).unwrap();
        let orig = hm(&[("x", "abc")]);
        assert_eq!(apply_header_rewrite(&orig, &cfg), orig, "非法正则不应改动");
    }

    fn tctx<'a>(headers: &'a HeaderMap, vars: &'a BTreeMap<String, String>) -> TemplateCtx<'a> {
        TemplateCtx {
            client_ip: "9.9.9.9",
            method: "POST",
            path: "api/v1/items",
            host: "example.com",
            query: "debug=1",
            req_headers: headers,
            vars,
            user: None,
        }
    }

    #[test]
    fn steps_set_remove_header_with_template() {
        let steps = parse_steps(
            r#"[
              {"op":"setHeader","dir":"req","name":"X-Path","value":"{{path}}?{{query.debug}}"},
              {"op":"removeHeader","dir":"req","name":"X-Drop"},
              {"op":"setHeader","dir":"req","name":"host","value":"evil"}
            ]"#,
        );
        assert_eq!(steps.len(), 3);
        let base = hm(&[("x-drop", "1")]);
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace { req_headers: base.clone(), ..Default::default() };
        run_request_steps(&steps, &mut ws, &ctx);
        assert_eq!(ws.req_headers.get("x-path").map(String::as_str), Some("api/v1/items?1"));
        assert!(ws.req_headers.get("x-drop").is_none());
        assert!(ws.req_headers.get("host").is_none(), "受保护头不可被 setHeader 注入");
    }

    #[test]
    fn steps_set_var_is_visible_to_later_steps() {
        let steps = parse_steps(
            r#"[
              {"op":"setVar","name":"tenant","value":"acme"},
              {"op":"setHeader","dir":"req","name":"X-Tenant","value":"{{local.tenant}}"}
            ]"#,
        );
        let base = HeaderMap::new();
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace::default();
        run_request_steps(&steps, &mut ws, &ctx);
        assert_eq!(ws.req_headers.get("x-tenant").map(String::as_str), Some("acme"));
    }

    #[test]
    fn steps_regex_applies_to_request_header() {
        let steps = parse_steps(
            r#"[{"op":"regex","dir":"req","target":"x-forwarded-for","pattern":"9\\.9\\.9\\.9","flags":"","replacement":"0.0.0.0"}]"#,
        );
        let base = hm(&[("x-forwarded-for", "9.9.9.9, 1.1.1.1")]);
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace { req_headers: base.clone(), ..Default::default() };
        run_request_steps(&steps, &mut ws, &ctx);
        assert_eq!(
            ws.req_headers.get("x-forwarded-for").map(String::as_str),
            Some("0.0.0.0, 1.1.1.1")
        );
    }

    #[test]
    fn steps_response_direction_is_skipped_in_request_phase() {
        let steps = parse_steps(r#"[{"op":"setHeader","dir":"res","name":"X-Res","value":"v"}]"#);
        let base = HeaderMap::new();
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace::default();
        run_request_steps(&steps, &mut ws, &ctx);
        assert!(ws.req_headers.is_empty(), "请求阶段不应执行响应方向步骤");
    }

    #[test]
    fn steps_are_capped_at_twenty_and_delay_at_five_seconds() {
        // 25 个 setHeader：只执行前 20 个
        let mut arr = Vec::new();
        for i in 0..25 {
            arr.push(format!(r#"{{"op":"setHeader","dir":"req","name":"X-{i}","value":"v"}}"#));
        }
        let steps = parse_steps(&format!("[{}]", arr.join(",")));
        assert_eq!(steps.len(), 25);
        let base = HeaderMap::new();
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace::default();
        run_request_steps(&steps, &mut ws, &ctx);
        assert_eq!(ws.req_headers.len(), MAX_STEPS);

        // delay 累计封顶 5000ms
        let delays = parse_steps(
            r#"[{"op":"delay","ms":3000},{"op":"delay","ms":3000},{"op":"delay","ms":3000}]"#,
        );
        assert_eq!(request_delay_ms(&delays), MAX_TOTAL_DELAY_MS);
    }

    #[test]
    fn script_step_is_detected_but_not_executed() {
        let steps = parse_steps(r#"[{"op":"script","phase":"req","code":"flow.kill()"}]"#);
        assert_eq!(steps.len(), 1);
        assert!(has_script_step(&steps), "脚本步必须可被识别（供守卫回退）");
        let base = HeaderMap::new();
        let vars = BTreeMap::new();
        let ctx = tctx(&base, &vars);
        let mut ws = StepWorkspace::default();
        run_request_steps(&steps, &mut ws, &ctx);
        assert!(ws.req_headers.is_empty(), "脚本步不应被执行");
    }

    #[test]
    fn malformed_steps_json_is_treated_as_no_steps() {
        assert!(parse_steps("").is_empty());
        assert!(parse_steps("[]").is_empty());
        assert!(parse_steps("not json").is_empty());
        assert!(parse_steps(r#"[{"op":"unknown"}]"#).is_empty());
    }

    #[test]
    fn full_ignores_empty_value() {
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"FULL","full":{"X-A":"","X-B":"ok"}}"#).unwrap();
        let out = apply_header_rewrite(&HeaderMap::new(), &cfg);
        assert!(out.get("x-a").is_none(), "空值不注入（TS 同口径）");
        assert_eq!(out.get("x-b").map(String::as_str), Some("ok"));
    }
}

// ===================== 改写步骤（rewriteSteps） =====================
//
// 对齐 NestJS `common/rewrite/steps.ts` 的**确定性**子集：
// `setHeader` / `removeHeader` / `jsonPath` / `regex` / `setVar` / `delay`。
//
// 明确不支持 `script` 步（需要 JS 沙箱）。含 script 步的规则由 server 侧
// `computeDataPlaneBlockers()` 守卫整体回退 NestJS，不会静默跳过。
//
// 硬约束（与 TS 逐条一致）：
// - 最多执行 20 步，超出直接忽略；
// - delay 累计上限 5000ms；
// - 单步异常吞掉，不影响其余步骤与转发；
// - `{{local.*}}` 变量在步骤间共享。

/// 步骤数上限（TS `MAX_STEPS`）
pub const MAX_STEPS: usize = 20;
/// delay 累计上限（TS `MAX_TOTAL_DELAY_MS`）
pub const MAX_TOTAL_DELAY_MS: u64 = 5000;

/// 单条改写步骤（TS `RewriteStep` 的镜像；只保留已实现的操作）
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "op")]
pub enum RewriteStep {
    #[serde(rename = "setHeader")]
    SetHeader {
        dir: String,
        name: String,
        #[serde(default)]
        value: String,
    },
    #[serde(rename = "removeHeader")]
    RemoveHeader { dir: String, name: String },
    #[serde(rename = "jsonPath")]
    JsonPath {
        path: String,
        #[serde(default)]
        value: serde_json::Value,
    },
    #[serde(rename = "regex")]
    Regex {
        dir: String,
        target: String,
        pattern: String,
        #[serde(default)]
        flags: String,
        #[serde(default)]
        replacement: String,
    },
    #[serde(rename = "setVar")]
    SetVar {
        name: String,
        #[serde(default)]
        value: String,
    },
    #[serde(rename = "delay")]
    Delay { #[serde(default)] ms: u64 },
    /// 脚本步：引擎不执行。保留变体以便**识别**（解析成功但跳过），
    /// 真正的拦截由 server 侧守卫完成——这里再挡一次，避免"解析失败当成空步骤"的错觉。
    #[serde(rename = "script")]
    Script {
        #[serde(default)]
        phase: String,
        #[serde(default)]
        code: String,
    },
}

/// 步骤执行的可变工作集（对齐 TS `RewriteWorkspace`）。
#[derive(Debug, Clone, Default)]
pub struct StepWorkspace {
    pub req_headers: HeaderMap,
    pub res_headers: HeaderMap,
    /// 响应体文本（请求阶段为空）
    pub res_body: String,
    pub vars: BTreeMap<String, String>,
}

/// 解析步骤数组；任何解析失败返回空（视为无步骤，与 TS 的 `Array.isArray` 兜底同义）。
pub fn parse_steps(text: &str) -> Vec<RewriteStep> {
    let t = text.trim();
    if t.is_empty() || t == "[]" || t == "null" {
        return Vec::new();
    }
    serde_json::from_str(t).unwrap_or_default()
}

/// 步骤数组里是否含脚本步（server 侧守卫据此回退稳定内核）。
pub fn has_script_step(steps: &[RewriteStep]) -> bool {
    steps.iter().any(|s| matches!(s, RewriteStep::Script { .. }))
}

/// 顺序执行请求阶段步骤。
///
/// 只跑请求相关步骤（`dir=req` / `setVar` / `delay`）；响应方向步骤跳过——
/// 与 TS `isRequestStep` 的过滤口径一致。
pub fn run_request_steps(steps: &[RewriteStep], ws: &mut StepWorkspace, ctx: &TemplateCtx<'_>) {
    let mut total_delay: u64 = 0;
    for step in steps.iter().take(MAX_STEPS) {
        // `{{local.*}}` 必须在步骤之间共享：每步都把 ctx.vars 指向工作集，
        // 与 TS `ctx.vars = ws.vars` 的口径一致（否则 setVar 写了也读不到）。
        let step_ctx = TemplateCtx {
            vars: &ws.vars,
            ..ctx.clone()
        };
        let ctx = &step_ctx;
        match step {
            RewriteStep::SetHeader { dir, name, value } => {
                if dir != "req" {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if key.is_empty() || is_protected_header(Direction::Req, &key) {
                    continue;
                }
                let v = template::resolve_template(value, ctx);
                ws.req_headers.insert(key, v);
            }
            RewriteStep::RemoveHeader { dir, name } => {
                if dir != "req" {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if is_protected_header(Direction::Req, &key) {
                    continue;
                }
                ws.req_headers.remove(&key);
            }
            RewriteStep::Regex {
                dir,
                target,
                pattern,
                flags,
                replacement,
            } => {
                if dir != "req" {
                    continue;
                }
                let key = target.to_ascii_lowercase();
                let Some(cur) = ws.req_headers.get(&key).cloned() else {
                    continue;
                };
                let cfg = RegexRewriteConfig {
                    pattern: template::resolve_template(pattern, ctx),
                    flags: flags.clone(),
                    replacement: template::resolve_template(replacement, ctx),
                };
                let Ok(re) = compile_regex(&cfg) else { continue };
                ws.req_headers
                    .insert(key, re.replace_all(&cur, cfg.replacement.as_str()).to_string());
            }
            RewriteStep::SetVar { name, value } => {
                let key = name.to_ascii_lowercase();
                if key.is_empty() || is_protected_header(Direction::Req, &key) {
                    continue;
                }
                let v = template::resolve_template(value, ctx);
                ws.vars.insert(name.clone(), v);
            }
            RewriteStep::Delay { ms } => {
                // 请求阶段按 TS 同步等待，但累计上限 5000ms；引擎是 async，
                // 这里只做**累计限额记账**，实际等待由调用方（需要时）执行，
                // 避免在热路径里阻塞 tokio worker 线程。
                let room = MAX_TOTAL_DELAY_MS.saturating_sub(total_delay);
                if room == 0 {
                    continue;
                }
                total_delay += (*ms).min(room);
            }
            // jsonPath 只作用于响应体，请求阶段跳过；script 步引擎不执行（由守卫兜底）
            RewriteStep::JsonPath { .. } | RewriteStep::Script { .. } => {}
        }
    }
}

/// 请求阶段步骤的实际累计延迟（供调用方决定是否 sleep；上限 5000ms）。
pub fn request_delay_ms(steps: &[RewriteStep]) -> u64 {
    let mut total = 0u64;
    for step in steps.iter().take(MAX_STEPS) {
        if let RewriteStep::Delay { ms } = step {
            let room = MAX_TOTAL_DELAY_MS.saturating_sub(total);
            if room == 0 {
                break;
            }
            total += (*ms).min(room);
        }
    }
    total
}
