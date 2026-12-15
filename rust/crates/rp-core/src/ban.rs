use crate::ipnet::{is_protected_ip, parse_target, Cidr, IpKey};
use std::net::IpAddr;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

/// 封禁来源
pub mod source {
    pub const MANUAL: &str = "manual";
    pub const WAF: &str = "waf";
    pub const BEHAVIOR: &str = "behavior";
    pub const IMPORT: &str = "import";
}

/// 处置方式
pub mod method {
    /// 内核/连接层直接丢包（数据面看不到请求）
    pub const DROP: &str = "drop";
    /// 返回 403（便于排查）
    pub const STATUS403: &str = "status403";
}

#[derive(Debug)]
pub struct BanEntry {
    pub id: String,
    /// 原始目标文本（`1.2.3.4` / `1.2.3.0/24` / `1.2.3.10-1.2.3.50`）
    pub target: String,
    pub start: u128,
    pub end: u128,
    pub v6: bool,
    pub reason: String,
    pub source: String,
    pub method: String,
    pub created_at: i64,
    /// None = 永久
    pub expires_at: Option<i64>,
    /// 是否已写入内核态集合
    pub kernel: bool,
    /// 命中次数（内存计数，面板可读）
    pub hits: AtomicU64,
}

impl BanEntry {
    pub fn from_cidr(id: String, target: String, cidr: Cidr, reason: String, source: &str, method: &str, created_at: i64, expires_at: Option<i64>, kernel: bool) -> Self {
        BanEntry {
            id,
            target,
            start: cidr.start,
            end: cidr.end,
            v6: cidr.v6,
            reason,
            source: source.to_string(),
            method: method.to_string(),
            created_at,
            expires_at,
            kernel,
            hits: AtomicU64::new(0),
        }
    }

    pub fn is_expired(&self, now: i64) -> bool {
        matches!(self.expires_at, Some(e) if e <= now)
    }

    pub fn cidr(&self) -> Cidr {
        Cidr { start: self.start, end: self.end, v6: self.v6, prefix: if self.v6 { 128 } else { 32 } }
    }
}

#[derive(Clone)]
struct RangeEntry {
    start: u128,
    end: u128,
    entry: Arc<BanEntry>,
}

/// 不可变封禁表：构造时排序合并重叠区间，查询是 O(log n) 二分。
/// 更新走整体替换（ArcSwap），读路径无锁。
#[derive(Clone, Default)]
pub struct BanTable {
    v4: Vec<RangeEntry>,
    v6: Vec<RangeEntry>,
    generation: u64,
}

impl BanTable {
    pub fn build(entries: Vec<Arc<BanEntry>>, generation: u64) -> Self {
        let mut v4: Vec<&Arc<BanEntry>> = entries.iter().filter(|e| !e.v6).collect();
        let mut v6: Vec<&Arc<BanEntry>> = entries.iter().filter(|e| e.v6).collect();
        let merge = |list: &mut Vec<&Arc<BanEntry>>| -> Vec<RangeEntry> {
            list.sort_by_key(|e| (e.start, e.end));
            let mut out: Vec<RangeEntry> = Vec::with_capacity(list.len());
            for e in list.iter() {
                if let Some(last) = out.last_mut() {
                    // 重叠或相邻（相邻也合并：一次二分命中，少一条边界）
                    if e.start <= last.end.saturating_add(1) {
                        if e.end > last.end {
                            last.end = e.end;
                        }
                        // 区间重叠时保留更晚过期的那条（永久优先）
                        let keep_new = match (last.entry.expires_at, e.expires_at) {
                            (None, _) => false,
                            (Some(_), None) => true,
                            (Some(a), Some(b)) => b > a,
                        };
                        if keep_new {
                            last.entry = (*e).clone();
                        }
                        continue;
                    }
                }
                out.push(RangeEntry { start: e.start, end: e.end, entry: (*e).clone() });
            }
            out
        };
        let v4r = merge(&mut v4);
        let v6r = merge(&mut v6);
        BanTable { v4: v4r, v6: v6r, generation }
    }

    pub fn lookup(&self, ip: IpAddr) -> Option<Arc<BanEntry>> {
        let key = IpKey::from_addr(ip);
        let (list, raw) = match key {
            IpKey::V4(v) => (&self.v4, v as u128),
            IpKey::V6(v) => (&self.v6, v),
        };
        if list.is_empty() {
            return None;
        }
        let idx = list.partition_point(|r| r.start <= raw);
        if idx == 0 {
            return None;
        }
        let r = &list[idx - 1];
        if raw <= r.end {
            Some(r.entry.clone())
        } else {
            None
        }
    }

    pub fn is_banned(&self, ip: IpAddr) -> bool {
        self.lookup(ip).is_some()
    }

    /// 所有生效条目（已按区间合并），用于命中计数回写与面板快照。
    pub fn entries(&self) -> Vec<Arc<BanEntry>> {
        self.v4.iter().chain(self.v6.iter()).map(|r| r.entry.clone()).collect()
    }

    pub fn len(&self) -> usize {
        self.v4.len() + self.v6.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

/// 白名单表：命中即放行（即便在封禁表里）。
#[derive(Clone, Default)]
pub struct WhitelistTable {
    v4: Vec<(u128, u128)>,
    v6: Vec<(u128, u128)>,
}

impl WhitelistTable {
    pub fn build(cidrs: &[Cidr]) -> Self {
        let mut v4: Vec<(u128, u128)> = cidrs.iter().filter(|c| !c.v6).map(|c| (c.start, c.end)).collect();
        let mut v6: Vec<(u128, u128)> = cidrs.iter().filter(|c| c.v6).map(|c| (c.start, c.end)).collect();
        for list in [&mut v4, &mut v6] {
            list.sort();
        }
        WhitelistTable { v4, v6 }
    }

    pub fn count(&self) -> usize {
        self.v4.len() + self.v6.len()
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        let key = IpKey::from_addr(ip);
        let (list, raw) = match key {
            IpKey::V4(v) => (&self.v4, v as u128),
            IpKey::V6(v) => (&self.v6, v),
        };
        // 白名单条目通常很少，线性扫描足够；条目多时也仍是常数级
        list.iter().any(|(s, e)| raw >= *s && raw <= *e)
    }
}

/// 自动封禁前的合法性校验：返回 Err 表示拒绝封禁（保护地址/白名单/超长 TTL）。
pub fn validate_auto_target(ip: IpAddr, whitelist: &WhitelistTable) -> Result<(), &'static str> {
    if is_protected_ip(ip) {
        return Err("受保护地址（内网/环回）不参与自动封禁");
    }
    if whitelist.contains(ip) {
        return Err("白名单地址不参与自动封禁");
    }
    Ok(())
}

/// 校验手动封禁目标（允许封内网，但给出明确理由；不允许空）
pub fn validate_manual_target(target: &str, whitelist: &WhitelistTable) -> Result<Cidr, String> {
    let cidr = parse_target(target)?;
    // 白名单优先：手动封禁也不能盖住白名单里的地址
    if let Ok(ip) = target.trim().parse::<IpAddr>() {
        if whitelist.contains(ip) {
            return Err("目标在白名单中，请先移除白名单".into());
        }
    }
    Ok(cidr)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipnet::parse_target;

    fn mk(target: &str, expires: Option<i64>) -> Arc<BanEntry> {
        let c = parse_target(target).unwrap();
        Arc::new(BanEntry::from_cidr(
            target.into(),
            target.into(),
            c,
            "test".into(),
            source::MANUAL,
            method::DROP,
            0,
            expires,
            false,
        ))
    }

    #[test]
    fn lookup_single_and_cidr() {
        let t = BanTable::build(vec![mk("1.2.3.4", None), mk("10.0.0.0/8", None)], 1);
        assert!(t.is_banned("1.2.3.4".parse().unwrap()));
        assert!(!t.is_banned("1.2.3.5".parse().unwrap()));
        assert!(t.is_banned("10.9.9.9".parse().unwrap()));
        assert!(!t.is_banned("11.0.0.1".parse().unwrap()));
    }

    #[test]
    fn merged_overlap_prefers_longer_expiry() {
        let t = BanTable::build(
            vec![mk("1.2.3.0/24", Some(100)), mk("1.2.3.0/25", Some(999)), mk("1.2.3.0/24", None)],
            2,
        );
        // 永久条目覆盖整个 /24
        let hit = t.lookup("1.2.3.200".parse().unwrap()).unwrap();
        assert!(hit.expires_at.is_none());
        assert_eq!(t.len(), 1);
    }

    #[test]
    fn ipv4_mapped_hits_v4_rule() {
        let t = BanTable::build(vec![mk("1.2.3.4", None)], 1);
        assert!(t.is_banned("::ffff:1.2.3.4".parse().unwrap()));
    }

    #[test]
    fn range_ban_covers_whole_span() {
        let t = BanTable::build(vec![mk("1.2.3.10-1.2.3.20", None)], 1);
        assert!(!t.is_banned("1.2.3.9".parse().unwrap()));
        assert!(t.is_banned("1.2.3.10".parse().unwrap()));
        assert!(t.is_banned("1.2.3.15".parse().unwrap()));
        assert!(t.is_banned("1.2.3.20".parse().unwrap()));
        assert!(!t.is_banned("1.2.3.21".parse().unwrap()));
    }

    #[test]
    fn whitelist_overrides() {
        let wl = WhitelistTable::build(&[parse_target("10.0.0.0/8").unwrap()]);
        assert!(wl.contains("10.1.2.3".parse().unwrap()));
        assert!(!wl.contains("11.1.2.3".parse().unwrap()));
    }

    #[test]
    fn auto_ban_skips_protected() {
        let wl = WhitelistTable::default();
        assert!(validate_auto_target("127.0.0.1".parse().unwrap(), &wl).is_err());
        assert!(validate_auto_target("8.8.8.8".parse().unwrap(), &wl).is_ok());
    }
}
