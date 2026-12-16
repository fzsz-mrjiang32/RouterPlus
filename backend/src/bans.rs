use std::net::IpAddr;

use ipnet::IpNet;

use crate::models::Ban;

#[derive(Clone, Debug)]
pub struct BanEntry {
    pub id: i64,
    pub target: String,
    pub net: IpNet,
    pub reason: String,
    /// drop | status403
    pub method: String,
    pub expires_at: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct BanTable {
    entries: Vec<BanEntry>,
}

impl BanTable {
    pub fn build(bans: &[Ban]) -> Self {
        let entries = bans
            .iter()
            .filter_map(|b| {
                let net = parse_net(&b.target)?;
                Some(BanEntry {
                    id: b.id,
                    target: b.target.clone(),
                    net,
                    reason: b.reason.clone(),
                    method: b.method.clone(),
                    expires_at: b.expires_at,
                })
            })
            .collect();
        Self { entries }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// 命中检查：先匹配网段更具体的（/32 优先于 /24），过期条目忽略。
    pub fn check(&self, ip: IpAddr, now: i64) -> Option<&BanEntry> {
        let mut hit: Option<&BanEntry> = None;
        for e in &self.entries {
            if let Some(exp) = e.expires_at {
                if exp <= now {
                    continue;
                }
            }
            if e.net.contains(&ip) {
                match hit {
                    Some(cur) if cur.net.prefix_len() >= e.net.prefix_len() => {}
                    _ => hit = Some(e),
                }
            }
        }
        hit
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

    fn ban(id: i64, target: &str, method: &str, expires_at: Option<i64>) -> Ban {
        Ban {
            id,
            target: target.into(),
            reason: String::new(),
            source: "manual".into(),
            method: method.into(),
            hits: 0,
            created_at: 0,
            expires_at,
        }
    }

    #[test]
    fn exact_ip_and_cidr() {
        let table = BanTable::build(&[
            ban(1, "10.0.0.0/8", "status403", None),
            ban(2, "1.2.3.4", "drop", None),
        ]);
        assert_eq!(table.check("10.9.8.7".parse().unwrap(), 100).unwrap().id, 1);
        assert_eq!(table.check("1.2.3.4".parse().unwrap(), 100).unwrap().id, 2);
        assert!(table.check("8.8.8.8".parse().unwrap(), 100).is_none());
    }

    #[test]
    fn more_specific_wins() {
        let table = BanTable::build(&[
            ban(1, "10.0.0.0/8", "status403", None),
            ban(2, "10.1.2.3", "drop", None),
        ]);
        assert_eq!(table.check("10.1.2.3".parse().unwrap(), 100).unwrap().id, 2);
        assert_eq!(table.check("10.1.2.4".parse().unwrap(), 100).unwrap().id, 1);
    }

    #[test]
    fn expired_is_ignored() {
        let table = BanTable::build(&[ban(1, "1.2.3.4", "drop", Some(50))]);
        assert!(table.check("1.2.3.4".parse().unwrap(), 100).is_none());
        assert!(table.check("1.2.3.4".parse().unwrap(), 49).is_some());
    }
}
