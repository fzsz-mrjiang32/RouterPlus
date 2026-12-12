//! 线程安全统计（阶段1骨架 → 阶段3细化）。
//!
//! 设计：全局原子计数（热路径零锁）+ 按维度明细（Mutex<HashMap>，冷路径查询）。
//! 所有计数器用 Arc 共享，tokio 多线程 worker 无锁累加。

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
    pub dropped: AtomicU64,
    pub blocked: AtomicU64,
    pub errors: AtomicU64,
    pub bytes_in: AtomicU64,
    pub bytes_out: AtomicU64,
    /// 阶段3细化：请求延迟（微秒累计 / 计数），快照算均值
    pub latency_us_sum: AtomicU64,
    pub latency_count: AtomicU64,
}

impl Counters {
    pub fn snapshot(&self) -> CounterSnapshot {
        CounterSnapshot {
            requests: self.requests.load(Ordering::Relaxed),
            forwarded: self.forwarded.load(Ordering::Relaxed),
            mocked: self.mocked.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            blocked: self.blocked.load(Ordering::Relaxed),
            errors: self.errors.load(Ordering::Relaxed),
            bytes_in: self.bytes_in.load(Ordering::Relaxed),
            bytes_out: self.bytes_out.load(Ordering::Relaxed),
            latency_us_sum: self.latency_us_sum.load(Ordering::Relaxed),
            latency_count: self.latency_count.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
pub struct CounterSnapshot {
    pub requests: u64,
    pub forwarded: u64,
    pub mocked: u64,
    pub dropped: u64,
    pub blocked: u64,
    pub errors: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub latency_us_sum: u64,
    pub latency_count: u64,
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

/// 单条维度的统计明细。
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
pub struct DimStat {
    pub count: u64,
    pub bytes: u64,
    pub errors: u64,
}

/// 多维明细：按 host / rule / ip 聚合（阶段3会加更多维度与时序）。
#[derive(Debug, Default)]
struct Details {
    by_host: HashMap<String, DimStat>,
    by_rule: HashMap<String, DimStat>,
    by_ip: HashMap<String, DimStat>,
}

/// 引擎统计句柄：Arc 共享到各 worker。
#[derive(Debug, Clone, Default)]
pub struct Stats {
    pub counters: Arc<Counters>,
    details: Arc<Mutex<Details>>,
}

impl Stats {
    pub fn new() -> Self {
        Self::default()
    }

    /// 热路径：只累加全局原子计数。
    pub fn inc_requests(&self) {
        self.counters.requests.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_bytes(&self, direction: Direction, n: u64) {
        match direction {
            Direction::In => self.counters.bytes_in.fetch_add(n, Ordering::Relaxed),
            Direction::Out => self.counters.bytes_out.fetch_add(n, Ordering::Relaxed),
        };
    }

    /// 阶段3细化：记录单次请求延迟（微秒）。
    pub fn record_latency_us(&self, us: u64) {
        self.counters.latency_us_sum.fetch_add(us, Ordering::Relaxed);
        self.counters.latency_count.fetch_add(1, Ordering::Relaxed);
    }

    pub fn outcome(&self, o: Outcome) {
        let c = match o {
            Outcome::Forwarded => &self.counters.forwarded,
            Outcome::Mocked => &self.counters.mocked,
            Outcome::Dropped => &self.counters.dropped,
            Outcome::Blocked => &self.counters.blocked,
            Outcome::Error => &self.counters.errors,
        };
        c.fetch_add(1, Ordering::Relaxed);
    }

    /// 冷路径：记录维度明细（有字符串分配，但只在有维度值时调用）。
    pub fn record_dim(&self, dim: Dimension, key: &str, bytes: u64, error: bool) {
        if key.is_empty() {
            return;
        }
        if let Ok(mut d) = self.details.lock() {
            let map = match dim {
                Dimension::Host => &mut d.by_host,
                Dimension::Rule => &mut d.by_rule,
                Dimension::Ip => &mut d.by_ip,
            };
            let e = map.entry(key.to_string()).or_default();
            e.count += 1;
            e.bytes += bytes;
            if error {
                e.errors += 1;
            }
        }
    }

    /// 控制面查询：返回完整快照（全局 + 各维度排序后的 top N）。
    pub fn snapshot(&self, top: usize) -> StatsSnapshot {
        let counters = self.counters.snapshot();
        let d = self.details.lock().ok().map(|g| DetailSnapshot {
            by_host: top_sorted(&g.by_host, top),
            by_rule: top_sorted(&g.by_rule, top),
            by_ip: top_sorted(&g.by_ip, top),
        });
        StatsSnapshot {
            counters,
            details: d.unwrap_or_default(),
        }
    }
}

fn top_sorted(map: &HashMap<String, DimStat>, top: usize) -> Vec<(String, DimStat)> {
    let mut v: Vec<(String, DimStat)> = map
        .iter()
        .map(|(k, s)| (k.clone(), s.clone()))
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
    Error,
}

#[derive(Debug, Clone, Copy)]
pub enum Dimension {
    Host,
    Rule,
    Ip,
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
}
