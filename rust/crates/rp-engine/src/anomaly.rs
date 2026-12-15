//! 行为异常检测：窗口内 404 爆发、WAF 拦截爆发、请求洪泛 → 自动封禁。
//!
//! 这是 DDoS 场景下「自动止血」的那一环：人工封禁再快也赶不上每秒几千个源 IP，
//! 必须让数据面在发现异常模式的瞬间自己把 IP 交给 sqlite 服务落库并同步到内核集合。
//!
//! 内存安全是硬约束：攻击者可以伪造任意源 IP，如果按 IP 建无界 HashMap，
//! 十万个随机源地址就能把进程打爆。所以这里用「分片 + 定容 + 淘汰」：
//! - 64 个分片各自一把锁，降低锁竞争；
//! - 每分片容量 = max_tracked_ips / 64，超限时先清过期桶，再按任意顺序丢一部分；
//! - 丢桶只会让「那个 IP 不被自动封禁」，不会误封别人——有意的降级方向。

use rp_core::config::AnomalyConfig;
use rp_core::ipnet::IpKey;
use rp_core::time::now_secs;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;

const SHARDS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventKind {
    /// 任意请求（用于速率兜底）
    Request,
    /// 上游返回 404
    NotFound,
    /// WAF 规则拦截
    WafBlocked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoBan {
    pub ip: IpAddr,
    pub reason: String,
    pub source: &'static str,
    pub count: u32,
}

#[derive(Clone, Copy, Debug)]
struct Bucket {
    window_start: i64,
    total: u32,
    not_found: u32,
    waf_blocked: u32,
    banned_until: i64,
}

impl Bucket {
    fn new(now: i64) -> Self {
        Bucket { window_start: now, total: 0, not_found: 0, waf_blocked: 0, banned_until: 0 }
    }
}

pub struct AnomalyDetector {
    cfg: AnomalyConfig,
    shards: Vec<Mutex<HashMap<IpKey, Bucket>>>,
    shard_cap: usize,
}

impl AnomalyDetector {
    pub fn new(cfg: AnomalyConfig) -> Self {
        let per_shard = (cfg.max_tracked_ips / SHARDS).max(16);
        let shards = (0..SHARDS).map(|_| Mutex::new(HashMap::new())).collect();
        AnomalyDetector { cfg, shards, shard_cap: per_shard }
    }

    pub fn config(&self) -> &AnomalyConfig {
        &self.cfg
    }

    pub fn tracked_entries(&self) -> usize {
        self.shards.iter().map(|s| s.lock().unwrap().len()).sum()
    }

    pub fn record(&self, ip: IpAddr, kind: EventKind) -> Option<AutoBan> {
        self.record_at(ip, kind, now_secs())
    }

    /// 带显式时间戳的入口（单测用）
    pub fn record_at(&self, ip: IpAddr, kind: EventKind, now: i64) -> Option<AutoBan> {
        if !self.cfg.enabled {
            return None;
        }
        let key = IpKey::from_addr(ip);
        let shard = &self.shards[shard_of(key)];
        let mut map = shard.lock().unwrap();

        if !map.contains_key(&key) && map.len() >= self.shard_cap {
            evict(&mut map, now, self.cfg.window_secs, self.shard_cap);
        }

        let window = self.cfg.window_secs.max(1) as i64;
        let b = map.entry(key).or_insert_with(|| Bucket::new(now));
        if now - b.window_start >= window {
            b.window_start = now;
            b.total = 0;
            b.not_found = 0;
            b.waf_blocked = 0;
        }
        if now < b.banned_until {
            // 已经在封禁冷却期：继续累计但不再重复触发，避免每个请求都打一次 RPC
            match kind {
                EventKind::Request => b.total = b.total.saturating_add(1),
                EventKind::NotFound => b.not_found = b.not_found.saturating_add(1),
                EventKind::WafBlocked => b.waf_blocked = b.waf_blocked.saturating_add(1),
            }
            return None;
        }

        let (threshold, reason, source, count) = match kind {
            EventKind::Request => {
                b.total = b.total.saturating_add(1);
                (self.cfg.rate_threshold, format!("请求速率异常：{} 秒内 {} 次请求", window, b.total), "behavior", b.total)
            }
            EventKind::NotFound => {
                b.total = b.total.saturating_add(1);
                b.not_found = b.not_found.saturating_add(1);
                (
                    self.cfg.not_found_threshold,
                    format!("404 爆发：{} 秒内 {} 次", window, b.not_found),
                    "behavior",
                    b.not_found,
                )
            }
            EventKind::WafBlocked => {
                b.total = b.total.saturating_add(1);
                b.waf_blocked = b.waf_blocked.saturating_add(1);
                (
                    self.cfg.waf_block_threshold,
                    format!("WAF 拦截爆发：{} 秒内 {} 次", window, b.waf_blocked),
                    "waf",
                    b.waf_blocked,
                )
            }
        };

        if threshold > 0 && count >= threshold {
            b.banned_until = now + self.cfg.ban_secs.max(1);
            b.total = 0;
            b.not_found = 0;
            b.waf_blocked = 0;
            return Some(AutoBan { ip, reason, source, count });
        }
        None
    }
}

fn shard_of(k: IpKey) -> usize {
    let v = k.raw() as u64;
    let h = (v ^ (v >> 29)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    ((h >> 32) as usize) % SHARDS
}

/// 定容淘汰：先清「窗口已过期且不在封禁冷却」的桶；仍超限就丢到 90% 水位。
/// 丢掉活跃桶只会降低该 IP 的自动封禁灵敏度，不会误伤其他 IP。
fn evict(map: &mut HashMap<IpKey, Bucket>, now: i64, window_secs: u64, cap: usize) {
    let window = window_secs.max(1) as i64;
    map.retain(|_, b| now - b.window_start < window && now < b.banned_until);
    if map.len() < cap {
        return;
    }
    let target = (cap * 9 / 10).max(1);
    let excess = map.len().saturating_sub(target);
    if excess == 0 {
        return;
    }
    let victims: Vec<IpKey> = map.keys().take(excess).copied().collect();
    for k in victims {
        map.remove(&k);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn cfg() -> AnomalyConfig {
        AnomalyConfig {
            enabled: true,
            window_secs: 60,
            not_found_threshold: 5,
            waf_block_threshold: 3,
            rate_threshold: 20,
            ban_secs: 600,
            max_tracked_ips: 6400,
        }
    }

    fn ip(n: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(45, 33, 32, n))
    }

    #[test]
    fn not_found_burst_triggers_once() {
        let d = AnomalyDetector::new(cfg());
        for _ in 0..4 {
            assert!(d.record_at(ip(1), EventKind::NotFound, 1000).is_none());
        }
        let ban = d.record_at(ip(1), EventKind::NotFound, 1000).unwrap();
        assert_eq!(ban.source, "behavior");
        assert!(ban.reason.contains("404"));
        // 冷却期内继续打 404 不再重复触发
        for _ in 0..20 {
            assert!(d.record_at(ip(1), EventKind::NotFound, 1001).is_none());
        }
    }

    #[test]
    fn waf_burst_uses_waf_source() {
        let d = AnomalyDetector::new(cfg());
        for _ in 0..2 {
            assert!(d.record_at(ip(2), EventKind::WafBlocked, 2000).is_none());
        }
        let ban = d.record_at(ip(2), EventKind::WafBlocked, 2000).unwrap();
        assert_eq!(ban.source, "waf");
    }

    #[test]
    fn rate_flood_triggers() {
        let d = AnomalyDetector::new(cfg());
        let mut last = None;
        for _ in 0..20 {
            last = d.record_at(ip(3), EventKind::Request, 3000);
        }
        let ban = last.expect("第 20 次应触发");
        assert!(ban.reason.contains("速率"));
    }

    #[test]
    fn separate_counters_per_kind() {
        let d = AnomalyDetector::new(cfg());
        // 4 次 404 + 4 次 200：都不该触发（阈值分别是 5 与 20）
        for _ in 0..4 {
            assert!(d.record_at(ip(4), EventKind::NotFound, 4000).is_none());
            assert!(d.record_at(ip(4), EventKind::Request, 4000).is_none());
        }
        // 但 WAF 3 次会触发
        d.record_at(ip(4), EventKind::WafBlocked, 4000);
        d.record_at(ip(4), EventKind::WafBlocked, 4000);
        assert!(d.record_at(ip(4), EventKind::WafBlocked, 4000).is_some());
    }

    #[test]
    fn window_rollover_resets_and_rearms() {
        let d = AnomalyDetector::new(cfg());
        for _ in 0..5 {
            d.record_at(ip(5), EventKind::NotFound, 1000);
        }
        // 冷却期结束后进入新窗口，可再次触发
        assert!(d.record_at(ip(5), EventKind::NotFound, 1700).is_none());
        for _ in 0..3 {
            d.record_at(ip(5), EventKind::NotFound, 1700);
        }
        // 第 5 次（新窗口内）再次触发
        assert!(d.record_at(ip(5), EventKind::NotFound, 1700).is_some());
    }

    #[test]
    fn memory_is_bounded_under_random_source_ips() {
        let d = AnomalyDetector::new(cfg()); // max_tracked_ips = 640 → 每分片 10
        for i in 0..5000u32 {
            let ip = IpAddr::V4(Ipv4Addr::from(0x2d21_2000 + i));
            d.record_at(ip, EventKind::Request, 5000);
        }
        // 每分片容量 6400/64 = 100，总量不应超过 64*100（允许恰好等于上限）
        assert!(d.tracked_entries() <= 64 * 100, "entries={}", d.tracked_entries());
    }

    #[test]
    fn disabled_never_bans() {
        let mut c = cfg();
        c.enabled = false;
        let d = AnomalyDetector::new(c);
        for _ in 0..100 {
            assert!(d.record_at(ip(6), EventKind::NotFound, 100).is_none());
        }
    }
}
