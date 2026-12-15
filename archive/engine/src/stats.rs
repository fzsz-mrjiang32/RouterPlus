//! 线程安全统计。
//!
//! 分三层，按"是否在请求热路径上"选择代价不同的实现：
//!
//! 1. **全局计数**：纯原子变量，热路径零锁、零分配。
//! 2. **延迟直方图**：定长原子桶（对数刻度），热路径一次原子加，可算 p50/p95/p99。
//! 3. **维度明细**（host / rule / ip）：16 路分片 `Mutex<HashMap>`，热路径取分片锁；
//!    命中已有 key 时用 `get_mut` 直接查，不分配 String；仅首次见到的 key 才插入。
//!
//! 早期实现是单把 `Mutex<HashMap>` + 每次 `key.to_string()`，在 8 核以上会变成
//! 全局串行点（详见 docs/data-plane-migration.md 的压测记录）。

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// 全局计数：代理请求热路径上只碰原子变量，不做字符串分配。
#[derive(Debug, Default)]
pub struct Counters {
    pub requests: AtomicU64,
    pub forwarded: AtomicU64,
    pub mocked: AtomicU64,
    pub redirected: AtomicU64,
    pub dropped: AtomicU64,
    pub blocked: AtomicU64,
    pub errors: AtomicU64,
    pub bytes_in: AtomicU64,
    pub bytes_out: AtomicU64,
    /// 请求延迟（微秒累计 / 计数），快照算均值
    pub latency_us_sum: AtomicU64,
    pub latency_count: AtomicU64,
    /// 最大单请求延迟（微秒）
    pub latency_max_us: AtomicU64,
}

impl Counters {
    pub fn snapshot(&self) -> CounterSnapshot {
        CounterSnapshot {
            requests: self.requests.load(Ordering::Relaxed),
            forwarded: self.forwarded.load(Ordering::Relaxed),
            mocked: self.mocked.load(Ordering::Relaxed),
            redirected: self.redirected.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            blocked: self.blocked.load(Ordering::Relaxed),
            errors: self.errors.load(Ordering::Relaxed),
            bytes_in: self.bytes_in.load(Ordering::Relaxed),
            bytes_out: self.bytes_out.load(Ordering::Relaxed),
            latency_us_sum: self.latency_us_sum.load(Ordering::Relaxed),
            latency_count: self.latency_count.load(Ordering::Relaxed),
            latency_max_us: self.latency_max_us.load(Ordering::Relaxed),
            // 分位由 Stats::snapshot 从直方图补齐
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
pub struct CounterSnapshot {
    pub requests: u64,
    pub forwarded: u64,
    pub mocked: u64,
    pub redirected: u64,
    pub dropped: u64,
    pub blocked: u64,
    pub errors: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub latency_us_sum: u64,
    pub latency_count: u64,
    pub latency_max_us: u64,
    /// 分位延迟（微秒）；样本不足时为 0
    pub latency_p50_us: u64,
    pub latency_p95_us: u64,
    pub latency_p99_us: u64,
}

impl CounterSnapshot {
    /// 平均延迟（微秒），无样本时为 0。
    pub fn avg_latency_us(&self) -> u64 {
        if self.latency_count == 0 {
            0
        } else {
            self.latency_us_sum / self.latency_count
        }
    }
}

// ---------------------------------------------------------------------------
// 延迟直方图：0..127µs 精确单桶，之后按 2 的幂分 8 等分（误差 ≤ 12.5%）
// ---------------------------------------------------------------------------

const HIST_LINEAR: usize = 128;
const HIST_BUCKETS: usize = 592;

#[derive(Debug)]
pub struct Histogram {
    buckets: [AtomicU64; HIST_BUCKETS],
}

impl Default for Histogram {
    fn default() -> Self {
        Self {
            // 原子数组无法 derive Default，这里显式构造
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }
}

impl Histogram {
    #[inline]
    pub fn record(&self, us: u64) {
        let i = bucket_index(us);
        self.buckets[i].fetch_add(1, Ordering::Relaxed);
    }

    /// 返回 (p50, p95, p99) 微秒估计值（桶下界，保守估计）；无样本返回 0。
    pub fn quantiles(&self) -> (u64, u64, u64) {
        // 快照一次，避免扫描过程中计数变化导致累积值错乱
        let mut counts = [0u64; HIST_BUCKETS];
        let mut total = 0u64;
        for (i, b) in self.buckets.iter().enumerate() {
            let v = b.load(Ordering::Relaxed);
            counts[i] = v;
            total += v;
        }
        if total == 0 {
            return (0, 0, 0);
        }
        let q = |p: f64| -> u64 {
            // 目标名次（1-based）
            let rank = ((total as f64) * p).ceil().max(1.0) as u64;
            let mut acc = 0u64;
            for (i, c) in counts.iter().enumerate() {
                acc += *c;
                if acc >= rank {
                    return bucket_lower_bound(i);
                }
            }
            bucket_lower_bound(HIST_BUCKETS - 1)
        };
        (q(0.50), q(0.95), q(0.99))
    }
}

#[inline]
fn bucket_index(us: u64) -> usize {
    if us < HIST_LINEAR as u64 {
        return us as usize;
    }
    let log = 63 - us.leading_zeros() as usize; // floor(log2(us)) ≥ 7
    let sub = ((us >> (log - 3)) & 7) as usize; // 该数量级内的八分位
    (HIST_LINEAR + (log - 7) * 8 + sub).min(HIST_BUCKETS - 1)
}

#[inline]
fn bucket_lower_bound(i: usize) -> u64 {
    if i < HIST_LINEAR {
        return i as u64;
    }
    let n = i - HIST_LINEAR;
    let log = 7 + n / 8;
    let sub = n % 8;
    let unit = 1u64 << (log - 3);
    (1u64 << log) + (sub as u64) * unit
}

// ---------------------------------------------------------------------------
// 维度明细：分片，降低单锁争抢
// ---------------------------------------------------------------------------

/// 分片数。8 核以下收益递减，16 已足够把争抢压到可忽略。
const SHARDS: usize = 16;
/// 维度种类数（Host / Rule / Ip）
const DIMS: usize = 3;

/// 单条维度的统计明细。
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
pub struct DimStat {
    pub count: u64,
    pub bytes: u64,
    pub errors: u64,
}

type Shard = Mutex<HashMap<Box<str>, DimStat>>;

/// 引擎统计句柄：Arc 共享到各 worker。
#[derive(Debug, Clone)]
pub struct Stats {
    pub counters: Arc<Counters>,
    hist: Arc<Histogram>,
    /// DIMS × SHARDS 个分片，下标 = dim * SHARDS + shard
    shards: Arc<Vec<Shard>>,
}

impl Default for Stats {
    fn default() -> Self {
        Self {
            counters: Arc::new(Counters::default()),
            hist: Arc::new(Histogram::default()),
            shards: Arc::new(
                (0..DIMS * SHARDS)
                    .map(|_| Mutex::new(HashMap::new()))
                    .collect(),
            ),
        }
    }
}

impl Stats {
    pub fn new() -> Self {
        Self::default()
    }

    /// 热路径：只累加全局原子计数。
    #[inline]
    pub fn inc_requests(&self) {
        self.counters.requests.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn add_bytes(&self, direction: Direction, n: u64) {
        if n == 0 {
            return;
        }
        match direction {
            Direction::In => self.counters.bytes_in.fetch_add(n, Ordering::Relaxed),
            Direction::Out => self.counters.bytes_out.fetch_add(n, Ordering::Relaxed),
        };
    }

    /// 记录单次请求延迟（微秒）：均值累加 + 直方图分桶。
    #[inline]
    pub fn record_latency_us(&self, us: u64) {
        self.counters.latency_us_sum.fetch_add(us, Ordering::Relaxed);
        self.counters.latency_count.fetch_add(1, Ordering::Relaxed);
        self.counters.latency_max_us.fetch_max(us, Ordering::Relaxed);
        self.hist.record(us);
    }

    #[inline]
    pub fn outcome(&self, o: Outcome) {
        let c = match o {
            Outcome::Forwarded => &self.counters.forwarded,
            Outcome::Mocked => &self.counters.mocked,
            Outcome::Redirected => &self.counters.redirected,
            Outcome::Dropped => &self.counters.dropped,
            Outcome::Blocked => &self.counters.blocked,
            Outcome::Error => &self.counters.errors,
        };
        c.fetch_add(1, Ordering::Relaxed);
    }

    /// 维度明细：只在有维度值时调用。
    ///
    /// 已存在的 key 走 `get_mut(&str)`，不分配；只有首次出现的 key 才 `into()` 一次。
    pub fn record_dim(&self, dim: Dimension, key: &str, bytes: u64, error: bool) {
        if key.is_empty() {
            return;
        }
        let shard = (fnv1a(key.as_bytes()) as usize) % SHARDS;
        let idx = dim as usize * SHARDS + shard;
        // 统计锁中毒不影响数据面：直接取回内部 map 继续用
        let mut map = match self.shards[idx].lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        match map.get_mut(key) {
            Some(e) => {
                e.count += 1;
                e.bytes += bytes;
                if error {
                    e.errors += 1;
                }
            }
            None => {
                map.insert(
                    Box::from(key),
                    DimStat {
                        count: 1,
                        bytes,
                        errors: u64::from(error),
                    },
                );
            }
        }
    }

    /// 控制面查询：返回完整快照（全局 + 各维度排序后的 top N）。
    pub fn snapshot(&self, top: usize) -> StatsSnapshot {
        let mut counters = self.counters.snapshot();
        let (p50, p95, p99) = self.hist.quantiles();
        counters.latency_p50_us = p50;
        counters.latency_p95_us = p95;
        counters.latency_p99_us = p99;

        let mut by_host: HashMap<Box<str>, DimStat> = HashMap::new();
        let mut by_rule: HashMap<Box<str>, DimStat> = HashMap::new();
        let mut by_ip: HashMap<Box<str>, DimStat> = HashMap::new();
        for (i, shard) in self.shards.iter().enumerate() {
            let map = match shard.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let target = match i / SHARDS {
                0 => &mut by_host,
                1 => &mut by_rule,
                _ => &mut by_ip,
            };
            for (k, v) in map.iter() {
                let e = target.entry(k.clone()).or_default();
                e.count += v.count;
                e.bytes += v.bytes;
                e.errors += v.errors;
            }
        }

        StatsSnapshot {
            counters,
            details: DetailSnapshot {
                by_host: top_sorted(&by_host, top),
                by_rule: top_sorted(&by_rule, top),
                by_ip: top_sorted(&by_ip, top),
            },
        }
    }
}

/// FNV-1a：只为选分片，不追求密码学强度，热路径开销远低于 SipHash。
#[inline]
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn top_sorted(map: &HashMap<Box<str>, DimStat>, top: usize) -> Vec<(String, DimStat)> {
    let mut v: Vec<(String, DimStat)> = map
        .iter()
        .map(|(k, s)| (k.to_string(), s.clone()))
        .collect();
    v.sort_by(|a, b| b.1.count.cmp(&a.1.count).then_with(|| a.0.cmp(&b.0)));
    v.truncate(top);
    v
}

#[derive(Debug, Clone, Copy)]
pub enum Direction {
    In,
    Out,
}

#[derive(Debug, Clone, Copy)]
pub enum Outcome {
    Forwarded,
    Mocked,
    Dropped,
    Blocked,
    /// v2.0.0-a6：redirect（301/302/307/308）跳转，独立于 mock 统计。
    Redirected,
    Error,
}

#[derive(Debug, Clone, Copy)]
pub enum Dimension {
    Host = 0,
    Rule = 1,
    Ip = 2,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct DetailSnapshot {
    pub by_host: Vec<(String, DimStat)>,
    pub by_rule: Vec<(String, DimStat)>,
    pub by_ip: Vec<(String, DimStat)>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatsSnapshot {
    pub counters: CounterSnapshot,
    pub details: DetailSnapshot,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_accumulate_across_clones() {
        let s = Stats::new();
        let s2 = s.clone();
        s.inc_requests();
        s2.inc_requests();
        s.outcome(Outcome::Forwarded);
        s.add_bytes(Direction::In, 10);
        s2.add_bytes(Direction::Out, 20);
        let snap = s.snapshot(5).counters;
        assert_eq!(snap.requests, 2);
        assert_eq!(snap.forwarded, 1);
        assert_eq!(snap.bytes_in, 10);
        assert_eq!(snap.bytes_out, 20);
    }

    #[test]
    fn dimensions_sorted_by_count() {
        let s = Stats::new();
        for _ in 0..3 {
            s.record_dim(Dimension::Host, "a.example", 10, false);
        }
        s.record_dim(Dimension::Host, "b.example", 5, true);
        let snap = s.snapshot(5);
        assert_eq!(snap.details.by_host[0].0, "a.example");
        assert_eq!(snap.details.by_host[0].1.count, 3);
        assert_eq!(snap.details.by_host[1].1.errors, 1);
    }

    #[test]
    fn dimensions_are_sharded_and_merged() {
        let s = Stats::new();
        // 大量不同 host 会散到不同分片；快照必须全部汇总，不丢条目
        for i in 0..500 {
            s.record_dim(Dimension::Host, &format!("h{i}.example"), 1, false);
        }
        let snap = s.snapshot(1000);
        assert_eq!(snap.details.by_host.len(), 500);
        assert!(snap.details.by_host.iter().all(|(_, v)| v.count == 1));
        assert_eq!(snap.details.by_rule.len(), 0);
        assert_eq!(snap.details.by_ip.len(), 0);
    }

    #[test]
    fn same_key_across_dimensions_is_isolated() {
        let s = Stats::new();
        s.record_dim(Dimension::Host, "x", 1, false);
        s.record_dim(Dimension::Rule, "x", 2, true);
        let snap = s.snapshot(10);
        assert_eq!(snap.details.by_host[0].1.count, 1);
        assert_eq!(snap.details.by_rule[0].1.count, 1);
        assert_eq!(snap.details.by_rule[0].1.errors, 1);
        assert_eq!(snap.details.by_rule[0].1.bytes, 2);
    }

    #[test]
    fn histogram_buckets_are_monotonic_and_bounded() {
        for us in [0u64, 1, 63, 127, 128, 129, 200, 255, 1000, 10_000, 1_000_000] {
            let i = bucket_index(us);
            assert!(i < HIST_BUCKETS, "us={us} idx={i}");
            let lo = bucket_lower_bound(i);
            assert!(lo <= us, "下界不得超过真实值: us={us} lo={lo}");
            // 误差上界：低于 128µs 精确，之上不超过 12.5%
            if us >= 128 {
                assert!(us - lo <= us / 8 + 1, "us={us} lo={lo}");
            } else {
                assert_eq!(lo, us);
            }
        }
    }

    #[test]
    fn quantiles_reflect_distribution() {
        let s = Stats::new();
        // 100 个样本：90 个 100µs，9 个 1000µs，1 个 10000µs
        for _ in 0..90 {
            s.record_latency_us(100);
        }
        for _ in 0..9 {
            s.record_latency_us(1000);
        }
        s.record_latency_us(10_000);
        let c = s.snapshot(1).counters;
        assert_eq!(c.latency_count, 100);
        assert_eq!(c.latency_max_us, 10_000);
        assert_eq!(c.latency_p50_us, 100);
        assert!(
            (950..=1000).contains(&c.latency_p95_us),
            "p95={}",
            c.latency_p95_us
        );
        // p99 落在 1000µs 桶（下界 960），桶下界是保守估计
        assert!((950..=1000).contains(&c.latency_p99_us), "p99={}", c.latency_p99_us);
    }

    #[test]
    fn empty_quantiles_are_zero() {
        let s = Stats::new();
        let c = s.snapshot(1).counters;
        assert_eq!(
            (c.latency_p50_us, c.latency_p95_us, c.latency_p99_us),
            (0, 0, 0)
        );
        assert_eq!(c.avg_latency_us(), 0);
    }

    #[test]
    fn empty_dimension_key_is_ignored() {
        let s = Stats::new();
        s.record_dim(Dimension::Ip, "", 5, false);
        let snap = s.snapshot(5);
        assert!(snap.details.by_ip.is_empty());
    }
}
