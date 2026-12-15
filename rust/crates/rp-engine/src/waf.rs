//! WAF 规则匹配。规则来自 sqlite 服务（`waf.list`），进程内编译成匹配器热路径复用。
//!
//! 支持四类匹配维度：path / query / ua 文本匹配（包含、通配符、`re:` 正则），
//! 以及 ip / cidr 网段匹配。命中动作 block 直接 403 并计入异常检测（连续命中会触发自动封禁）。

use regex::Regex;
use rp_core::ipnet::{parse_target, Cidr, IpKey};
use serde_json::Value;
use std::net::IpAddr;

#[derive(Clone, Debug)]
pub enum Matcher {
    /// 大小写不敏感的包含匹配
    Contains(String),
    Regex(Regex),
    Cidr(Cidr),
}

#[derive(Clone, Debug)]
pub struct WafRule {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub action: String,
    pub matcher: Matcher,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WafHit {
    pub rule_id: String,
    pub name: String,
    pub action: String,
}

#[derive(Clone, Default)]
pub struct WafEngine {
    rules: Vec<WafRule>,
}

impl WafEngine {
    /// 从 `waf.list` 的行构造。非法正则/CIDR 不阻断启动，收集到 warnings 里。
    pub fn compile(rows: &[Value]) -> (Self, Vec<String>) {
        let mut rules = Vec::new();
        let mut warnings = Vec::new();
        for row in rows {
            let enabled = row.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            if !enabled {
                continue;
            }
            let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = row.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let kind = row.get("kind").and_then(|v| v.as_str()).unwrap_or("path").to_string();
            let pattern = row.get("pattern").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let action = row.get("action").and_then(|v| v.as_str()).unwrap_or("block").to_string();
            if pattern.is_empty() {
                continue;
            }
            let matcher = match kind.as_str() {
                "cidr" | "ip" => match parse_target(&pattern) {
                    Ok(c) => Matcher::Cidr(c),
                    Err(e) => {
                        warnings.push(format!("WAF 规则 {id} CIDR 非法：{e}"));
                        continue;
                    }
                },
                "path" | "query" | "ua" => match compile_text(&pattern) {
                    Ok(m) => m,
                    Err(e) => {
                        warnings.push(format!("WAF 规则 {id} 正则非法：{e}"));
                        continue;
                    }
                },
                other => {
                    warnings.push(format!("WAF 规则 {id} 类型未知：{other}"));
                    continue;
                }
            };
            rules.push(WafRule { id, name, kind, action, matcher });
        }
        (WafEngine { rules }, warnings)
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 返回第一条命中的规则
    pub fn check(&self, ip: IpAddr, path: &str, query: &str, ua: &str) -> Option<WafHit> {
        if self.rules.is_empty() {
            return None;
        }
        let path_l = path.to_ascii_lowercase();
        let query_l = query.to_ascii_lowercase();
        let ua_l = ua.to_ascii_lowercase();
        let key = IpKey::from_addr(ip);
        for r in &self.rules {
            let hit = match &r.matcher {
                Matcher::Cidr(c) => key.is_v6() == c.v6 && key.raw() >= c.start && key.raw() <= c.end,
                Matcher::Contains(s) => match r.kind.as_str() {
                    "path" => path_l.contains(s.as_str()),
                    "query" => query_l.contains(s.as_str()),
                    "ua" => ua_l.contains(s.as_str()),
                    _ => false,
                },
                Matcher::Regex(re) => {
                    let target = match r.kind.as_str() {
                        "path" => &path,
                        "query" => query,
                        "ua" => ua,
                        _ => "",
                    };
                    re.is_match(target)
                }
            };
            if hit {
                return Some(WafHit { rule_id: r.id.clone(), name: r.name.clone(), action: r.action.clone() });
            }
        }
        None
    }
}

fn compile_text(pattern: &str) -> Result<Matcher, String> {
    if let Some(rest) = pattern.strip_prefix("re:") {
        let re = Regex::new(rest).map_err(|e| e.to_string())?;
        return Ok(Matcher::Regex(re));
    }
    if pattern.contains('*') {
        let mut out = String::from("(?i)^");
        for ch in pattern.chars() {
            if ch == '*' {
                out.push_str(".*");
            } else {
                out.push_str(&regex::escape(&ch.to_string()));
            }
        }
        out.push('$');
        let re = Regex::new(&out).map_err(|e| e.to_string())?;
        return Ok(Matcher::Regex(re));
    }
    Ok(Matcher::Contains(pattern.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn engine() -> WafEngine {
        let rows = vec![
            json!({"id":"r1","name":"sqlmap","enabled":true,"kind":"ua","pattern":"sqlmap","action":"block"}),
            json!({"id":"r2","name":"dotenv","enabled":true,"kind":"path","pattern":".env","action":"block"}),
            json!({"id":"r3","name":"wp","enabled":true,"kind":"path","pattern":"/wp-*","action":"log"}),
            json!({"id":"r4","name":"bad-union","enabled":true,"kind":"query","pattern":"re:union\\s+select","action":"block"}),
            json!({"id":"r5","name":"badnet","enabled":true,"kind":"cidr","pattern":"45.33.32.0/24","action":"block"}),
            json!({"id":"r6","name":"disabled","enabled":false,"kind":"path","pattern":"/anything","action":"block"}),
        ];
        WafEngine::compile(&rows).0
    }

    #[test]
    fn ua_and_path_contains() {
        let e = engine();
        assert_eq!(e.check("8.8.8.8".parse().unwrap(), "/", "", "sqlmap/1.0").unwrap().rule_id, "r1");
        assert_eq!(e.check("8.8.8.8".parse().unwrap(), "/.env", "", "curl").unwrap().rule_id, "r2");
        assert!(e.check("8.8.8.8".parse().unwrap(), "/index.html", "", "Mozilla").is_none());
    }

    #[test]
    fn wildcard_and_regex() {
        let e = engine();
        let hit = e.check("8.8.8.8".parse().unwrap(), "/wp-admin/x", "", "curl").unwrap();
        assert_eq!(hit.rule_id, "r3");
        assert_eq!(hit.action, "log");
        let hit = e.check("8.8.8.8".parse().unwrap(), "/search", "id=1 union  select 1", "curl").unwrap();
        assert_eq!(hit.rule_id, "r4");
    }

    #[test]
    fn cidr_rule_matches_v4_mapped() {
        let e = engine();
        assert_eq!(e.check("45.33.32.9".parse().unwrap(), "/", "", "").unwrap().rule_id, "r5");
        assert!(e.check("45.33.33.9".parse().unwrap(), "/", "", "").is_none());
    }

    #[test]
    fn disabled_rule_ignored_and_bad_regex_reported() {
        let (e, warn) = WafEngine::compile(&[
            json!({"id":"bad","enabled":true,"kind":"path","pattern":"re:([","action":"block"}),
            json!({"id":"off","enabled":false,"kind":"path","pattern":"x","action":"block"}),
        ]);
        assert_eq!(e.len(), 0);
        assert_eq!(warn.len(), 1);
    }
}
