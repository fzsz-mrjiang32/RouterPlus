use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Default)]
pub struct Counter(AtomicU64);

impl Counter {
    pub fn inc(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }
    pub fn add(&self, n: u64) {
        if n > 0 {
            self.0.fetch_add(n, Ordering::Relaxed);
        }
    }
    pub fn get(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

const BUCKETS: usize = 24;

/// 2 的幂桶延迟直方图（毫秒）：桶 i 覆盖 [2^i, 2^(i+1))。
/// 用固定 24 个原子计数换「无锁 + 可算 p95」，足够定位 DDoS 期间的尾延迟。
pub struct Histogram {
    buckets: [AtomicU64; BUCKETS],
    total: AtomicU64,
    sum_ms: AtomicU64,
}

impl Default for Histogram {
    fn default() -> Self {
        Histogram {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            total: AtomicU64::new(0),
            sum_ms: AtomicU64::new(0),
        }
    }
}

impl Histogram {
    pub fn observe(&self, ms: u64) {
        let idx = if ms == 0 {
            0
        } else {
            (63 - ms.leading_zeros()) as usize
        };
        let idx = idx.min(BUCKETS - 1);
        self.buckets[idx].fetch_add(1, Ordering::Relaxed);
        self.total.fetch_add(1, Ordering::Relaxed);
        self.sum_ms.fetch_add(ms, Ordering::Relaxed);
    }

    /// 分位估算：返回该分位所在桶的上界（保守值）
    pub fn quantile(&self, q: f64) -> u64 {
        let total = self.total.load(Ordering::Relaxed);
        if total == 0 {
            return 0;
        }
        let target = ((total as f64) * q).ceil() as u64;
        let mut acc = 0u64;
        for (i, b) in self.buckets.iter().enumerate() {
            acc += b.load(Ordering::Relaxed);
            if acc >= target {
                let upper = 1u64 << (i + 1).min(63);
                return upper;
            }
        }
        1u64 << BUCKETS
    }

    pub fn count(&self) -> u64 {
        self.total.load(Ordering::Relaxed)
    }

    pub fn avg_ms(&self) -> f64 {
        let total = self.total.load(Ordering::Relaxed);
        if total == 0 {
            return 0.0;
        }
        self.sum_ms.load(Ordering::Relaxed) as f64 / total as f64
    }
}

pub struct Metrics {
    pub requests: Counter,
    pub blocked_waf: Counter,
    pub blocked_rule: Counter,
    pub rate_limited: Counter,
    pub auto_banned: Counter,
    pub upstream_errors: Counter,
    pub upstream_timeouts: Counter,
    pub conn_accepted: Counter,
    pub conn_dropped_banned: Counter,
    pub conn_rejected_limit: Counter,
    pub tls_handshakes: Counter,
    pub tls_handshake_failed: Counter,
    pub cache_hits: Counter,
    pub cache_stale_hits: Counter,
    pub cache_misses: Counter,
    pub bytes_in: Counter,
    pub bytes_out: Counter,
    pub status_2xx: Counter,
    pub status_3xx: Counter,
    pub status_4xx: Counter,
    pub status_5xx: Counter,
    pub latency: Histogram,
}

impl Default for Metrics {
    fn default() -> Self {
        Metrics {
            requests: Counter::default(),
            blocked_waf: Counter::default(),
            blocked_rule: Counter::default(),
            rate_limited: Counter::default(),
            auto_banned: Counter::default(),
            upstream_errors: Counter::default(),
            upstream_timeouts: Counter::default(),
            conn_accepted: Counter::default(),
            conn_dropped_banned: Counter::default(),
            conn_rejected_limit: Counter::default(),
            tls_handshakes: Counter::default(),
            tls_handshake_failed: Counter::default(),
            cache_hits: Counter::default(),
            cache_stale_hits: Counter::default(),
            cache_misses: Counter::default(),
            bytes_in: Counter::default(),
            bytes_out: Counter::default(),
            status_2xx: Counter::default(),
            status_3xx: Counter::default(),
            status_4xx: Counter::default(),
            status_5xx: Counter::default(),
            latency: Histogram::default(),
        }
    }
}

impl Metrics {
    pub fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "requests": self.requests.get(),
            "blockedWaf": self.blocked_waf.get(),
            "blockedRule": self.blocked_rule.get(),
            "rateLimited": self.rate_limited.get(),
            "autoBanned": self.auto_banned.get(),
            "upstreamErrors": self.upstream_errors.get(),
            "upstreamTimeouts": self.upstream_timeouts.get(),
            "connAccepted": self.conn_accepted.get(),
            "connDroppedBanned": self.conn_dropped_banned.get(),
            "connRejectedLimit": self.conn_rejected_limit.get(),
            "tlsHandshakes": self.tls_handshakes.get(),
            "tlsHandshakeFailed": self.tls_handshake_failed.get(),
            "cacheHits": self.cache_hits.get(),
            "cacheStaleHits": self.cache_stale_hits.get(),
            "cacheMisses": self.cache_misses.get(),
            "bytesIn": self.bytes_in.get(),
            "bytesOut": self.bytes_out.get(),
            "status2xx": self.status_2xx.get(),
            "status3xx": self.status_3xx.get(),
            "status4xx": self.status_4xx.get(),
            "status5xx": self.status_5xx.get(),
            "latency": {
                "count": self.latency.count(),
                "avgMs": self.latency.avg_ms(),
                "p50Ms": self.latency.quantile(0.50),
                "p95Ms": self.latency.quantile(0.95),
                "p99Ms": self.latency.quantile(0.99),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn histogram_quantiles() {
        let h = Histogram::default();
        for _ in 0..90 {
            h.observe(3);
        }
        for _ in 0..10 {
            h.observe(200);
        }
        assert_eq!(h.count(), 100);
        // 3ms 落在桶 [2,4) → p50 上界 4ms
        assert_eq!(h.quantile(0.50), 4);
        // p95 落在 200ms 所在桶
        assert!(h.quantile(0.95) >= 256);
    }
}
