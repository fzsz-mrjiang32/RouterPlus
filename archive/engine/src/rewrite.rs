//! 头改写与改写步骤（v2.0.0-a7 请求侧，v2.0.0-a8 补齐响应侧）。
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
//! v2.0.0-a8 补齐：
//! - `rewriteResHeaders`：同一套 `HeaderRewriteConfig`，保护头按**响应**方向判定；
//! - `rewriteSteps` 的响应方向步骤（setHeader/removeHeader/regex，`dir=res`）；
//! - `rewriteReqBody`：请求体整体替换（取最后一条命中的规则，对齐 TS）。
//!
//! 仍然**不实现**（由 server 侧回退保护兜底）：
//! - `script` 步（需要 JS 沙箱）；
//! - 响应体 `jsonPath` 改写（要改 body 长度与编码，风险高，暂不迁移）。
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

/// 按配置改写头集合（`direction` 决定保护名单：请求头 / 响应头）。
/// 异常/非法配置返回原集合（调用方无需再兜底）。
pub fn apply_header_rewrite(
    headers: &HeaderMap,
    cfg: &HeaderRewriteConfig,
    direction: Direction,
) -> HeaderMap {
    let mut out = headers.clone();
    match cfg.mode.to_uppercase().as_str() {
        "FULL" => {
            if let Some(full) = &cfg.full {
                for (k, v) in full {
                    let key = k.to_ascii_lowercase();
                    if is_protected_header(direction, &key) || v.is_empty() {
                        continue;
                    }
                    out.insert(key, v.clone());
                }
            }
        }
        "JSON_PATH" => {
            if let (Some(target), Some(patch)) = (&cfg.target, &cfg.json_path) {
                let key = target.to_ascii_lowercase();
                if !is_protected_header(direction, &key) {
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
                if !is_protected_header(direction, &key) {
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
            if is_protected_header(direction, &key) {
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

/// 路径中的危险片段：一律拒绝，避免通过 patch 污染原型链。
/// 与 TS `FORBIDDEN_SEGMENTS` 逐字一致。
fn is_forbidden_segment(seg: &str) -> bool {
    seg.eq_ignore_ascii_case("__proto__")
        || seg.eq_ignore_ascii_case("constructor")
        || seg.eq_ignore_ascii_case("prototype")
}

/// 对已解析的 JSON 值逐条应用点路径覆写（原地修改）。
///
/// 语义与 TS `applyObjectPatch` **完全一致**（头改写 JSON_PATH 模式与响应体共用）：
/// - 普通路径：覆写指定字段；中间段缺失时**创建** `{}`（TS `jsonSetPath` 行为）；
/// - `path+` 结尾：追加模式（字符串 CSV 去重追加 / 数组按 elemID 去重追加）；
/// - 危险段（`__proto__`/`constructor`/`prototype`）一律跳过；
/// - 数组索引越界 / 非数字段返回 false（不扩张数组）。
///
/// @return 是否至少有一条路径成功修改。
pub fn apply_object_patch(
    root: &mut serde_json::Value,
    patch: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    let mut changed = false;
    for (path, value) in patch {
        if json_set_path(root, path, value.clone()) {
            changed = true;
        }
    }
    changed
}

/// 单条点路径覆写：头改写 JSON_PATH 模式与响应体 jsonPath 步骤共用入口。
pub fn apply_json_path(root: &mut serde_json::Value, path: &str, value: serde_json::Value) -> bool {
    json_set_path(root, path, value)
}

/// 按点路径在 root 中设置或追加值（对齐 TS `jsonSetPath`）。
fn json_set_path(root: &mut serde_json::Value, path: &str, value: serde_json::Value) -> bool {
    let (body, append_mode) = match path.strip_suffix('+') {
        Some(p) => (p, true),
        None => (path, false),
    };
    let parts: Vec<&str> = body.split('.').collect();
    if parts.is_empty() || parts.iter().any(|s| is_forbidden_segment(s)) {
        return false;
    }

    let mut cur = root;
    for (i, seg) in parts.iter().enumerate() {
        let last = i == parts.len() - 1;
        if !last {
            match cur {
                serde_json::Value::Object(map) => {
                    // TS：中间段缺失或为 null 时创建空对象继续下钻
                    if !map.contains_key(*seg) || map.get(*seg).map(|v| v.is_null()).unwrap_or(true) {
                        map.insert(seg.to_string(), serde_json::Value::Object(serde_json::Map::new()));
                    }
                    cur = map.get_mut(*seg).unwrap();
                }
                serde_json::Value::Array(arr) => {
                    let idx = match seg.parse::<usize>() {
                        Ok(i) if i < arr.len() => i,
                        _ => return false,
                    };
                    cur = &mut arr[idx];
                }
                _ => return false,
            }
            continue;
        }

        // 最后一段：设置或追加（显式 return，循环体本身返回 ()）
        return match cur {
            serde_json::Value::Object(map) => {
                if !append_mode {
                    map.insert(seg.to_string(), value);
                    true
                } else {
                    json_append_map(map, seg, value)
                }
            }
            serde_json::Value::Array(arr) => {
                let idx = match seg.parse::<usize>() {
                    Ok(i) if i < arr.len() => i,
                    _ => return false,
                };
                if append_mode {
                    let (next, changed) = json_append_value(&arr[idx], &value);
                    if changed {
                        arr[idx] = next;
                    }
                    changed
                } else {
                    arr[idx] = value;
                    true
                }
            }
            _ => false,
        };
    }
    #[allow(unreachable_code)]
    false
}

/// 在对象的指定 key 上追加值（对齐 TS `jsonAppendMap`）。
fn json_append_map(node: &mut serde_json::Map<String, serde_json::Value>, key: &str, value: serde_json::Value) -> bool {
    let Some(existing) = node.get(key).cloned() else {
        node.insert(key.to_string(), value);
        return true;
    };
    if existing.is_null() {
        node.insert(key.to_string(), value);
        return true;
    }
    let (next, changed) = json_append_value(&existing, &value);
    if changed {
        node.insert(key.to_string(), next);
    }
    changed
}

/// 将 value 追加到 existing 上（对齐 TS `jsonAppendValue`）。
/// - string：逗号分隔去重追加；
/// - array：按 elemID（packageName / name）去重追加；
/// - 其他：不修改。
fn json_append_value(existing: &serde_json::Value, value: &serde_json::Value) -> (serde_json::Value, bool) {
    if let Some(text) = existing.as_str() {
        let Some(toks) = csv_tokens(value) else {
            return (existing.clone(), false);
        };
        let mut have: Vec<String> = Vec::new();
        for t in split_csv(text) {
            if !have.contains(&t) {
                have.push(t);
            }
        }
        let mut changed = false;
        for t in toks {
            if t.is_empty() || have.contains(&t) {
                continue;
            }
            have.push(t);
            changed = true;
        }
        return (
            serde_json::Value::String(have.join(",")),
            changed,
        );
    }

    if let Some(arr) = existing.as_array() {
        let mut have: Vec<String> = arr.iter().map(elem_id).collect();
        let mut next = arr.clone();
        let mut changed = false;
        for e in multi(value) {
            let id = elem_id(&e);
            if id.is_empty() || have.contains(&id) {
                continue;
            }
            have.push(id);
            next.push(e);
            changed = true;
        }
        return (serde_json::Value::Array(next), changed);
    }

    (existing.clone(), false)
}

/// 拆分为去空、trim 后的 CSV token（对齐 TS `splitCSV`）。
fn split_csv(s: &str) -> Vec<String> {
    s.split(',')
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

/// 将 value 转为 CSV token 数组（对齐 TS `csvTokens`）。
fn csv_tokens(value: &serde_json::Value) -> Option<Vec<String>> {
    if let Some(s) = value.as_str() {
        return Some(split_csv(s));
    }
    if let Some(arr) = value.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for e in arr {
            if !e.is_string() {
                return None;
            }
            out.push(e.as_str().unwrap().to_string());
        }
        return Some(out);
    }
    if let Some(n) = value.as_number() {
        return Some(vec![n.to_string()]);
    }
    if let Some(b) = value.as_bool() {
        return Some(vec![b.to_string()]);
    }
    None
}

/// 单值包装为单元素数组（对齐 TS `multi`）。
fn multi(value: &serde_json::Value) -> Vec<serde_json::Value> {
    if let Some(arr) = value.as_array() {
        arr.clone()
    } else {
        vec![value.clone()]
    }
}

/// 为数组元素生成去重标识（对齐 TS `elemID`）：
/// 对象优先 packageName，其次 name，否则 JSON 序列化。
fn elem_id(e: &serde_json::Value) -> String {
    if let Some(obj) = e.as_object() {
        if let Some(pkg) = obj.get("packageName").and_then(|v| v.as_str()) {
            if !pkg.is_empty() {
                return format!("pkg:{}", pkg);
            }
        }
        if let Some(name) = obj.get("name").and_then(|v| v.as_str()) {
            if !name.is_empty() {
                return format!("name:{}", name);
            }
        }
    }
    serde_json::to_string(e).unwrap_or_default()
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
        let out = apply_header_rewrite(&hm(&[("host", "real.com"), ("x-old", "1")]), &cfg, Direction::Req);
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
        let out = apply_header_rewrite(&hm(&[("x-forwarded-for", "1.2.3.4, 9.9.9.9")]), &cfg, Direction::Req);
        assert_eq!(out.get("x-forwarded-for").map(String::as_str), Some("0.0.0.0, 9.9.9.9"));
    }

    #[test]
    fn json_path_mode_creates_missing_keys() {
        // v2.0.0-a9：点路径语义对齐 TS applyObjectPatch——中间段缺失时创建 {}，
        // 不再静默跳过（旧实现的 patches_existing_key_only 是语义偏差）。
        let cfg = HeaderRewriteConfig::parse(
            r#"{"mode":"JSON_PATH","target":"X-Meta","jsonPath":{"user.role":"admin","missing.k":"v"}}"#,
        )
        .unwrap();
        let out = apply_header_rewrite(&hm(&[("x-meta", r#"{"user":{"role":"guest"}}"#)]), &cfg, Direction::Req);
        let parsed: serde_json::Value = serde_json::from_str(out.get("x-meta").unwrap()).unwrap();
        assert_eq!(parsed["user"]["role"], "admin");
        assert_eq!(parsed["missing"]["k"], "v", "缺失中间键应被创建");
    }

    #[test]
    fn object_patch_append_csv_dedups() {
        let mut root: serde_json::Value = serde_json::from_str(r#"{"tags":"a,b"}"#).unwrap();
        let patch: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"tags+":"b,c,d"}"#).unwrap();
        assert!(apply_object_patch(&mut root, &patch));
        assert_eq!(root["tags"], "a,b,c,d", "CSV 追加需去重并保持顺序");
        // 全部重复 -> 无变化
        let patch2: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"tags+":"a,b"}"#).unwrap();
        assert!(!apply_object_patch(&mut root, &patch2));
    }

    #[test]
    fn object_patch_append_array_dedups_by_package_name() {
        let mut root: serde_json::Value = serde_json::from_str(
            r#"{"list":[{"packageName":"com.a","v":1}]}"#,
        )
        .unwrap();
        let patch: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
            r#"{"list+":[{"packageName":"com.a","v":2},{"packageName":"com.b","v":3}]}"#,
        )
        .unwrap();
        assert!(apply_object_patch(&mut root, &patch));
        let list = root["list"].as_array().unwrap();
        assert_eq!(list.len(), 2, "packageName 相同视为同一元素，不追加");
        assert_eq!(list[1]["packageName"], "com.b");
    }

    #[test]
    fn object_patch_rejects_forbidden_segments() {
        let mut root: serde_json::Value = serde_json::from_str(r#"{"a":1}"#).unwrap();
        let patch: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
            r#"{"__proto__.x":"evil","constructor.y":"evil","prototype.z":"evil"}"#,
        )
        .unwrap();
        assert!(!apply_object_patch(&mut root, &patch), "危险段应全部跳过");
        assert_eq!(root, serde_json::from_str::<serde_json::Value>(r#"{"a":1}"#).unwrap());
    }

    #[test]
    fn object_patch_array_index_and_creation() {
        let mut root: serde_json::Value = serde_json::from_str(r#"{"arr":[{"x":1}]}"#).unwrap();
        let patch: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"arr.0.y":2,"deep.new.leaf":"ok"}"#).unwrap();
        assert!(apply_object_patch(&mut root, &patch));
        assert_eq!(root["arr"][0]["y"], 2);
        assert_eq!(root["deep"]["new"]["leaf"], "ok");
        // 数组越界不扩张数组
        let patch2: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"arr.9.z":1}"#).unwrap();
        assert!(!apply_object_patch(&mut root, &patch2));
        assert_eq!(root["arr"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn remove_list_drops_headers_but_not_protected() {
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"FULL","remove":["X-Debug","host"]}"#).unwrap();
        let out = apply_header_rewrite(&hm(&[("x-debug", "1"), ("host", "a.com")]), &cfg, Direction::Req);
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
        assert_eq!(apply_header_rewrite(&orig, &cfg, Direction::Req), orig, "非法正则不应改动");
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
    fn response_direction_uses_response_protected_list() {
        // content-encoding 在响应方向受保护，请求方向不受保护
        let cfg = HeaderRewriteConfig::parse(
            r#"{"mode":"FULL","full":{"content-encoding":"identity","x-edge":"1"}}"#,
        )
        .unwrap();
        let req = apply_header_rewrite(&HeaderMap::new(), &cfg, Direction::Req);
        assert_eq!(req.get("content-encoding").map(String::as_str), Some("identity"));
        let res = apply_header_rewrite(&HeaderMap::new(), &cfg, Direction::Res);
        assert!(res.get("content-encoding").is_none(), "响应方向 content-encoding 受保护");
        assert_eq!(res.get("x-edge").map(String::as_str), Some("1"));
    }

    #[test]
    fn response_steps_only_touch_res_headers() {
        let steps = parse_steps(
            r#"[
              {"op":"setHeader","dir":"res","name":"X-Cache","value":"HIT"},
              {"op":"setHeader","dir":"req","name":"X-Req","value":"1"},
              {"op":"setVar","name":"k","value":"v"}
            ]"#,
        );
        let mut ws = StepWorkspace {
            req_headers: HeaderMap::new(),
            res_headers: HeaderMap::new(),
            ..Default::default()
        };
        let vars = BTreeMap::new();
        let empty = HeaderMap::new();
        let c = tctx(&empty, &vars);
        run_response_steps(&steps, &mut ws, &c);
        assert_eq!(ws.res_headers.get("x-cache").map(String::as_str), Some("HIT"));
        assert!(ws.req_headers.get("x-req").is_none(), "dir=req 步骤在响应阶段跳过");
        assert!(ws.vars.is_empty(), "响应阶段不累加 setVar");
    }

    #[test]
    fn response_step_skips_protected_content_encoding() {
        let steps = parse_steps(
            r#"[{"op":"setHeader","dir":"res","name":"content-encoding","value":"identity"}]"#,
        );
        let mut ws = StepWorkspace::default();
        let vars = BTreeMap::new();
        let empty = HeaderMap::new();
        let c = tctx(&empty, &vars);
        run_response_steps(&steps, &mut ws, &c);
        assert!(
            ws.res_headers.get("content-encoding").is_none(),
            "响应方向的 content-encoding 是保护头，步骤也不得改写"
        );
    }

    #[test]
    fn full_ignores_empty_value() {
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"FULL","full":{"X-A":"","X-B":"ok"}}"#).unwrap();
        let out = apply_header_rewrite(&HeaderMap::new(), &cfg, Direction::Req);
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

/// 按方向取工作集里的头集合（请求 / 响应）。
#[inline]
fn target_headers(ws: &mut StepWorkspace, direction: Direction) -> &mut HeaderMap {
    match direction {
        Direction::Req => &mut ws.req_headers,
        Direction::Res => &mut ws.res_headers,
    }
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

/// 顺序执行请求阶段步骤（`run_steps(.., Direction::Req)` 的便捷包装）。
pub fn run_request_steps(steps: &[RewriteStep], ws: &mut StepWorkspace, ctx: &TemplateCtx<'_>) {
    run_steps(steps, ws, ctx, Direction::Req);
}

/// 顺序执行响应阶段步骤。
///
/// 响应阶段只处理 `dir=res` 的头类步骤（setHeader / removeHeader / regex）：
/// - `setVar` / `delay` 属于请求期语义，响应期跑没有意义（TS 也是 `isResponseStep` 过滤）；
/// - `jsonPath` 要改响应体长度与编码，引擎暂不执行（server 侧守卫会因响应体改写配置回退）。
pub fn run_response_steps(steps: &[RewriteStep], ws: &mut StepWorkspace, ctx: &TemplateCtx<'_>) {
    run_steps(steps, ws, ctx, Direction::Res);
}

/// 顺序执行步骤（`direction` 决定处理哪个方向的头）。
///
/// 请求阶段：`dir=req` 的头步骤 + `setVar` + `delay`；
/// 响应阶段：`dir=res` 的头步骤。
/// 与 TS `isRequestStep` / `isResponseStep` 的过滤口径一致。
pub fn run_steps(
    steps: &[RewriteStep],
    ws: &mut StepWorkspace,
    ctx: &TemplateCtx<'_>,
    direction: Direction,
) {
    let want = match direction {
        Direction::Req => "req",
        Direction::Res => "res",
    };
    let mut total_delay: u64 = 0;
    for step in steps.iter().take(MAX_STEPS) {
        // 借用顺序很重要：先按当前 vars 解析模板（不可变借用 ws.vars），
        // 解析结果落成 owned 值后再做可变写入。否则 setVar 后的可变借用
        // 会和 step_ctx 对 vars 的不可变借用冲突。
        match step {
            RewriteStep::SetHeader { dir, name, value } => {
                if dir != want {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if key.is_empty() || is_protected_header(direction, &key) {
                    continue;
                }
                let resolved = {
                    let step_ctx = TemplateCtx {
                        vars: &ws.vars,
                        ..ctx.clone()
                    };
                    template::resolve_template(value, &step_ctx)
                };
                target_headers(ws, direction).insert(key, resolved);
            }
            RewriteStep::RemoveHeader { dir, name } => {
                if dir != want {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if is_protected_header(direction, &key) {
                    continue;
                }
                target_headers(ws, direction).remove(&key);
            }
            RewriteStep::Regex {
                dir,
                target,
                pattern,
                flags,
                replacement,
            } => {
                if dir != want {
                    continue;
                }
                let key = target.to_ascii_lowercase();
                let Some(cur) = target_headers(ws, direction).get(&key).cloned() else {
                    continue;
                };
                let cfg = {
                    let step_ctx = TemplateCtx {
                        vars: &ws.vars,
                        ..ctx.clone()
                    };
                    RegexRewriteConfig {
                        pattern: template::resolve_template(pattern, &step_ctx),
                        flags: flags.clone(),
                        replacement: template::resolve_template(replacement, &step_ctx),
                    }
                };
                let Ok(re) = compile_regex(&cfg) else { continue };
                let next = re.replace_all(&cur, cfg.replacement.as_str()).to_string();
                target_headers(ws, direction).insert(key, next);
            }
            RewriteStep::SetVar { name, value } => {
                // 响应阶段不再累加变量：TS 的 isResponseStep 同样排除 setVar
                if direction == Direction::Res {
                    continue;
                }
                let key = name.to_ascii_lowercase();
                if key.is_empty() {
                    continue;
                }
                let resolved = {
                    let step_ctx = TemplateCtx {
                        vars: &ws.vars,
                        ..ctx.clone()
                    };
                    template::resolve_template(value, &step_ctx)
                };
                ws.vars.insert(name.clone(), resolved);
            }
            RewriteStep::Delay { ms } => {
                if direction == Direction::Res {
                    continue;
                }
                // 请求阶段按 TS 同步等待，但累计上限 5000ms；引擎是 async，
                // 这里只做**累计限额记账**，实际等待由调用方（需要时）执行，
                // 避免在热路径里阻塞 tokio worker 线程。
                let room = MAX_TOTAL_DELAY_MS.saturating_sub(total_delay);
                if room == 0 {
                    continue;
                }
                total_delay += (*ms).min(room);
            }
            // jsonPath 只作用于响应体，暂不执行；script 步引擎不执行（由守卫兜底）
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
