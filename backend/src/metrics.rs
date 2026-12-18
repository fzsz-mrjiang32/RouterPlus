//! 运行指标：进程内原子计数，`/metrics` 按 Prometheus 文本格式导出。
//! 只做累加，不做聚合查询；需要历史曲线请接 Prometheus 抓取。

use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Default)]
pub struct Metrics {
    pub requests: AtomicU64,
    pub blocked: AtomicU64,
    pub cache_hits: AtomicU64,
    pub cache_misses: AtomicU64,
    pub upstream_errors: AtomicU64,
    pub upgrades: AtomicU64,
    pub compressed: AtomicU64,
    pub bytes_in: AtomicU64,
    pub bytes_out: AtomicU64,
    /// 成功同步进 nftables set 的 IP 数（每次 reconcile 累加）
    pub nft_synced: AtomicU64,
    /// 内核态封禁降级次数（未编译 / 无 root / 命令失败）
    pub nft_degraded: AtomicU64,
    /// 流量事件队列满 / 通道关闭而丢弃的记录数
    pub traffic_dropped: AtomicU64,
}

impl Metrics {
    pub fn inc(&self, counter: &AtomicU64) {
        counter.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add(&self, counter: &AtomicU64, n: u64) {
        counter.fetch_add(n, Ordering::Relaxed);
    }

    pub fn render(&self) -> String {
        let v = |c: &AtomicU64| c.load(Ordering::Relaxed);
        let mut out = String::new();
        let metrics = [
            ("rp_requests_total", "数据面请求总数", &self.requests),
            (
                "rp_blocked_total",
                "被封禁/规则/WAF 拦下的请求数",
                &self.blocked,
            ),
            ("rp_cache_hits_total", "响应缓存命中次数", &self.cache_hits),
            (
                "rp_cache_misses_total",
                "响应缓存未命中次数",
                &self.cache_misses,
            ),
            (
                "rp_upstream_errors_total",
                "回源失败次数",
                &self.upstream_errors,
            ),
            (
                "rp_upgrades_total",
                "协议升级（WebSocket 等）次数",
                &self.upgrades,
            ),
            ("rp_compressed_total", "出站压缩的响应数", &self.compressed),
            ("rp_bytes_in_total", "请求字节数", &self.bytes_in),
            ("rp_bytes_out_total", "响应字节数", &self.bytes_out),
            (
                "rp_nft_synced_total",
                "同步进 nftables set 的 IP 数",
                &self.nft_synced,
            ),
            (
                "rp_nft_degraded_total",
                "内核态封禁降级次数（仅用户态生效）",
                &self.nft_degraded,
            ),
            (
                "rp_traffic_dropped_total",
                "流量事件队列满/关闭而丢弃的记录数",
                &self.traffic_dropped,
            ),
        ];
        for (name, help, counter) in metrics {
            out.push_str(&format!(
                "# HELP {name} {help}\n# TYPE {name} counter\n{name} {}\n",
                v(counter)
            ));
        }
        out
    }
}
