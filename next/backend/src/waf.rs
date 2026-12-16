use std::net::IpAddr;

use ipnet::IpNet;

use crate::models::WafRule;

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
    pub fn check(&self, ip: IpAddr, path: &str, query: &str, ua: &str) -> Option<&CompiledWaf> {
        self.rules.iter().find(|r| match r.kind {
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
        assert!(set.check(ip, "/app/.env", "", "curl").is_some());
        assert!(set.check(ip, "/", "", "SQLMap/1.7").is_some());
        assert!(set.check(ip, "/", "id=1 UNION SELECT 1", "curl").is_some());
        assert!(set.check(ip, "/ok", "a=1", "Mozilla").is_none());
    }

    #[test]
    fn matches_cidr_and_single_ip() {
        let set = WafSet::compile(&[rule(1, "ip", "10.0.0.0/8"), rule(2, "ip", "192.168.1.9")]);
        assert!(set
            .check("10.1.2.3".parse().unwrap(), "/", "", "")
            .is_some());
        assert!(set
            .check("192.168.1.9".parse().unwrap(), "/", "", "")
            .is_some());
        assert!(set
            .check("192.168.1.10".parse().unwrap(), "/", "", "")
            .is_none());
    }

    #[test]
    fn invalid_ip_pattern_is_skipped() {
        let set = WafSet::compile(&[rule(1, "ip", "not-an-ip")]);
        assert!(set.is_empty());
    }
}
