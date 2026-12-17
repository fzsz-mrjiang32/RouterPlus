use std::net::IpAddr;

use ipnet::IpNet;

use crate::error::AppError;
use crate::models::{WafRule, WafRuleInput};

/// 保存期校验（C3.3）：`kind` 未知、IP 网段解析失败、动作未实现，都在这里拒绝。
pub fn validate(input: &WafRuleInput) -> Result<(), AppError> {
    if !matches!(input.kind.as_str(), "ip" | "path" | "ua" | "query") {
        return Err(AppError::invalid(
            "kind",
            "invalid_kind",
            format!(
                "未知匹配类型 `{}`：只支持 ip / path / ua / query",
                input.kind
            ),
        ));
    }
    let pattern = input.pattern.trim();
    if pattern.is_empty() {
        return Err(AppError::invalid(
            "pattern",
            "invalid_pattern",
            "匹配内容不能为空",
        ));
    }
    if input.kind == "ip" && parse_net(pattern).is_none() {
        return Err(AppError::invalid(
            "pattern",
            "invalid_pattern",
            "ip 规则必须是单个 IP 或 CIDR，例如 192.0.2.1 或 10.0.0.0/8",
        ));
    }
    if input.action != "block" {
        return Err(AppError::invalid(
            "action",
            "invalid_action",
            format!(
                "当前只实现了 block（未实现的动作不能静默放过：{}）",
                input.action
            ),
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ip,
    Path,
    Ua,
    Query,
}

#[derive(Clone, Debug)]
pub struct CompiledWaf {
    pub id: i64,
    pub name: String,
    pub kind: Kind,
    pub pattern: String,
    /// ip 规则的网段（解析失败则跳过该规则）
    pub net: Option<IpNet>,
    pub action: String,
    /// NULL = 全局；否则只作用于该站点
    pub site_id: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct WafSet {
    rules: Vec<CompiledWaf>,
}

impl WafSet {
    pub fn compile(rules: &[WafRule]) -> Self {
        let rules = rules
            .iter()
            .filter(|r| r.enabled)
            .filter_map(|r| {
                let kind = match r.kind.as_str() {
                    "ip" => Kind::Ip,
                    "path" => Kind::Path,
                    "ua" => Kind::Ua,
                    "query" => Kind::Query,
                    _ => return None,
                };
                let net = if kind == Kind::Ip {
                    Some(parse_net(r.pattern.trim())?)
                } else {
                    None
                };
                Some(CompiledWaf {
                    id: r.id,
                    name: r.name.clone(),
                    kind,
                    pattern: r.pattern.clone(),
                    net,
                    action: r.action.clone(),
                    site_id: r.site_id,
                })
            })
            .collect();
        Self { rules }
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 返回第一条命中的 WAF 规则。
    pub fn check(
        &self,
        ip: IpAddr,
        path: &str,
        query: &str,
        ua: &str,
        site_id: Option<i64>,
    ) -> Option<&CompiledWaf> {
        self.rules
            .iter()
            .filter(|r| r.site_id.is_none() || r.site_id == site_id)
            .find(|r| match r.kind {
                Kind::Ip => r.net.map(|n| n.contains(&ip)).unwrap_or(false),
                Kind::Path => path.contains(r.pattern.as_str()),
                Kind::Ua => ua
                    .to_ascii_lowercase()
                    .contains(&r.pattern.to_ascii_lowercase()),
                Kind::Query => query
                    .to_ascii_lowercase()
                    .contains(&r.pattern.to_ascii_lowercase()),
            })
    }
}

pub fn parse_net(text: &str) -> Option<IpNet> {
    if let Ok(net) = text.parse::<IpNet>() {
        return Some(net);
    }
    let ip = text.parse::<IpAddr>().ok()?;
    Some(IpNet::from(ip))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: i64, kind: &str, pattern: &str) -> WafRule {
        WafRule {
            id,
            name: format!("w{id}"),
            enabled: true,
            kind: kind.into(),
            pattern: pattern.into(),
            action: "block".into(),
            created_at: 0,
            site_id: None,
        }
    }

    #[test]
    fn matches_path_and_ua_and_query() {
        let set = WafSet::compile(&[
            rule(1, "path", "/.env"),
            rule(2, "ua", "sqlmap"),
            rule(3, "query", "union select"),
        ]);
        let ip: IpAddr = "1.2.3.4".parse().unwrap();
        assert!(set.check(ip, "/app/.env", "", "curl", None).is_some());
        assert!(set.check(ip, "/", "", "SQLMap/1.7", None).is_some());
        assert!(set
            .check(ip, "/", "id=1 UNION SELECT 1", "curl", None)
            .is_some());
        assert!(set.check(ip, "/ok", "a=1", "Mozilla", None).is_none());
    }

    #[test]
    fn matches_cidr_and_single_ip() {
        let set = WafSet::compile(&[rule(1, "ip", "10.0.0.0/8"), rule(2, "ip", "192.168.1.9")]);
        assert!(set
            .check("10.1.2.3".parse().unwrap(), "/", "", "", None)
            .is_some());
        assert!(set
            .check("192.168.1.9".parse().unwrap(), "/", "", "", None)
            .is_some());
        assert!(set
            .check("192.168.1.10".parse().unwrap(), "/", "", "", None)
            .is_none());
    }

    #[test]
    fn invalid_ip_pattern_is_skipped() {
        let set = WafSet::compile(&[rule(1, "ip", "not-an-ip")]);
        assert!(set.is_empty());
    }

    fn input(kind: &str, pattern: &str, action: &str) -> WafRuleInput {
        WafRuleInput {
            name: "w".into(),
            enabled: true,
            kind: kind.into(),
            pattern: pattern.into(),
            action: action.into(),
            site_id: None,
        }
    }

    #[test]
    fn validate_rejects_rows_that_compile_would_drop() {
        assert!(validate(&input("header", "x", "block")).is_err());
        assert!(validate(&input("ip", "not-an-ip", "block")).is_err());
        assert!(validate(&input("ip", "10.0.0.0/8", "block")).is_ok());
        assert!(validate(&input("path", "  ", "block")).is_err());
        // 未实现的动作不能被存进库然后当没命中处理
        assert!(validate(&input("path", "/.env", "challenge")).is_err());
    }
}
