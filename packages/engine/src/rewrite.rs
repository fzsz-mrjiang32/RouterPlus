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

use serde::Deserialize;
use std::collections::BTreeMap;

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

/// 受保护头：连接语义头 + host/content-length，改写会破坏转发，一律跳过。
/// 与 TS `isProtectedHeader` 同口径（只挡真正危险的，其余头允许用户改）。
pub fn is_protected_header(name: &str) -> bool {
    matches!(
        name,
        "host"
            | "content-length"
            | "connection"
            | "keep-alive"
            | "transfer-encoding"
            | "upgrade"
            | "te"
            | "trailer"
            | "proxy-authorization"
            | "proxy-authenticate"
    )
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
                    if is_protected_header(&key) || v.is_empty() {
                        continue;
                    }
                    out.insert(key, v.clone());
                }
            }
        }
        "JSON_PATH" => {
            if let (Some(target), Some(patch)) = (&cfg.target, &cfg.json_path) {
                let key = target.to_ascii_lowercase();
                if !is_protected_header(&key) {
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
                if !is_protected_header(&key) {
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
            if is_protected_header(&key) {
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

    #[test]
    fn full_ignores_empty_value() {
        let cfg = HeaderRewriteConfig::parse(r#"{"mode":"FULL","full":{"X-A":"","X-B":"ok"}}"#).unwrap();
        let out = apply_header_rewrite(&HeaderMap::new(), &cfg);
        assert!(out.get("x-a").is_none(), "空值不注入（TS 同口径）");
        assert_eq!(out.get("x-b").map(String::as_str), Some("ok"));
    }
}
