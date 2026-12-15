use crate::anomaly::AnomalyDetector;
use crate::bans::BanState;
use crate::cache::{CacheRuleTable, ResponseCache};
use crate::metrics::Metrics;
use crate::waf::WafEngine;
use arc_swap::ArcSwap;
use axum::body::Body;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use rp_core::config::Config;
use rp_core::ipnet::IpKey;
use rp_core::rpc::RpcClient;
use rp_core::time::now_secs;
use rp_core::tls::{CertRecord, CertStore};
use serde_json::Value;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub type HttpClient = Client<HttpsConnector<HttpConnector>, Body>;

// ─────────────────────────── 站点与规则 ───────────────────────────

#[derive(Clone, Debug)]
pub struct SiteCfg {
    pub id: String,
    pub name: String,
    pub server_names: Vec<String>,
    pub target_scheme: String,
    pub target_host: String,
    pub target_port: u16,
    pub target_path: String,
    pub preserve_host: bool,
    pub cache_enabled: bool,
    pub cache_ttl: i64,
}

#[derive(Clone, Default)]
pub struct SiteTable {
    sites: Vec<SiteCfg>,
}

impl SiteTable {
    pub fn build(rows: &[Value]) -> Self {
        let mut sites = Vec::new();
        for r in rows {
            if !r.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                continue;
            }
            let host = r.get("targetHost").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if host.is_empty() {
                continue;
            }
            let names = r
                .get("serverNames")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            sites.push(SiteCfg {
                id: r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                name: r.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                server_names: names,
                target_scheme: r.get("targetScheme").and_then(|v| v.as_str()).unwrap_or("https").to_string(),
                target_host: host,
                target_port: r.get("targetPort").and_then(|v| v.as_u64()).unwrap_or(443) as u16,
                target_path: r.get("targetPath").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                preserve_host: r.get("preserveHost").and_then(|v| v.as_bool()).unwrap_or(false),
                cache_enabled: r.get("cacheEnabled").and_then(|v| v.as_bool()).unwrap_or(false),
                cache_ttl: r.get("cacheTtl").and_then(|v| v.as_i64()).unwrap_or(60).max(1),
            });
        }
        SiteTable { sites }
    }

    pub fn len(&self) -> usize {
        self.sites.len()
    }

    /// 按 Host 匹配：精确 > 通配（*.example.com）> 兜底站点（serverNames 为空）
    pub fn match_host(&self, host_header: &str) -> Option<&SiteCfg> {
        let host = host_header
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .trim_end_matches('.')
            .to_ascii_lowercase();
        if host.is_empty() {
            return self.sites.iter().find(|s| s.server_names.is_empty());
        }
        if let Some(s) = self.sites.iter().find(|s| s.server_names.iter().any(|n| n == &host)) {
            return Some(s);
        }
        if let Some(s) = self.sites.iter().find(|s| {
            s.server_names.iter().any(|n| {
                n.strip_prefix("*.").map(|suffix| host.ends_with(&format!(".{suffix}")) || host == suffix).unwrap_or(false)
            })
        }) {
            return Some(s);
        }
        self.sites.iter().find(|s| s.server_names.is_empty())
    }
}

#[derive(Clone, Debug)]
pub struct RuleCfg {
    pub id: String,
    pub site_id: String,
    pub name: String,
    pub match_path: String,
    pub match_method: String,
    pub action: String,
    pub target: String,
    pub status: u16,
}

#[derive(Clone, Default)]
pub struct RuleTable {
    rules: Vec<RuleCfg>,
}

impl RuleTable {
    pub fn build(rows: &[Value]) -> Self {
        let mut rules: Vec<RuleCfg> = rows
            .iter()
            .filter(|r| r.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true))
            .map(|r| RuleCfg {
                id: r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                site_id: r.get("siteId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                name: r.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                match_path: r.get("matchPath").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                match_method: r.get("matchMethod").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                action: r.get("action").and_then(|v| v.as_str()).unwrap_or("proxy").to_string(),
                target: r.get("target").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                status: r.get("status").and_then(|v| v.as_u64()).unwrap_or(0) as u16,
            })
            .collect();
        // 行已按 priority DESC 排序，这里再稳定排序一次以防数据源顺序变化
        rules.sort_by(|a, b| b.match_path.len().cmp(&a.match_path.len()));
        RuleTable { rules }
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn find(&self, site_id: &str, method: &str, path: &str) -> Option<&RuleCfg> {
        self.rules.iter().find(|r| {
            (r.site_id.is_empty() || r.site_id == site_id)
                && (r.match_method.is_empty() || r.match_method.eq_ignore_ascii_case(method))
                && (r.match_path.is_empty() || path.starts_with(r.match_path.as_str()))
        })
    }
}

// ─────────────────────────── 流量统计收集 ───────────────────────────

#[derive(Default, Clone, Copy)]
struct Counts {
    requests: i64,
    bytes_in: i64,
    bytes_out: i64,
    blocked: i64,
}

/// 分钟级聚合，engine 每 5 秒 flush 给 sqlite 服务。
/// 只保留当前分钟，避免内存随站点/状态码组合增长。
pub struct TrafficCollector {
    buckets: Mutex<HashMap<(i64, String, i64), Counts>>,
}

impl Default for TrafficCollector {
    fn default() -> Self {
        TrafficCollector { buckets: Mutex::new(HashMap::new()) }
    }
}

impl TrafficCollector {
    pub fn record(&self, site_id: &str, status: u16, bytes_in: u64, bytes_out: u64, blocked: bool) {
        let bucket = now_secs() / 60;
        let mut map = self.buckets.lock().unwrap();
        if map.len() > 2048 {
            map.retain(|(b, _, _), _| *b >= bucket);
        }
        let e = map.entry((bucket, site_id.to_string(), status as i64)).or_default();
        e.requests += 1;
        e.bytes_in += bytes_in as i64;
        e.bytes_out += bytes_out as i64;
        if blocked {
            e.blocked += 1;
        }
    }

    pub fn drain(&self) -> Vec<Value> {
        let mut map = self.buckets.lock().unwrap();
        let items = map
            .iter()
            .map(|((bucket, site_id, status), c)| {
                serde_json::json!({
                    "bucket": bucket,
                    "site_id": site_id,
                    "status": status,
                    "requests": c.requests,
                    "bytes_in": c.bytes_in,
                    "bytes_out": c.bytes_out,
                    "blocked": c.blocked,
                })
            })
            .collect();
        map.clear();
        items
    }
}

// ─────────────────────────── 流量明细（采样落库） ───────────────────────────

/// 采样后的逐请求明细。与分钟聚合分开：聚合用于看板，明细用于排障/反查。
/// 容量有上限且写满即丢最旧的一条，避免异常流量把引擎内存打爆。
pub struct TrafficLogCollector {
    rows: Mutex<std::collections::VecDeque<Value>>,
    cap: usize,
    /// 采样率用 f64 的位模式存原子值，支持运行时热更新（面板配置即时生效）。
    sample_rate_bits: std::sync::atomic::AtomicU64,
}

impl TrafficLogCollector {
    pub fn new(sample_rate: f64, cap: usize) -> Self {
        TrafficLogCollector {
            rows: Mutex::new(std::collections::VecDeque::with_capacity(cap.min(8192))),
            cap: cap.max(1),
            sample_rate_bits: std::sync::atomic::AtomicU64::new(sample_rate.clamp(0.0, 1.0).to_bits()),
        }
    }

    /// 运行时更新采样率（0~1），钳制后写原子值。
    pub fn set_sample_rate(&self, rate: f64) {
        self.sample_rate_bits.store(rate.clamp(0.0, 1.0).to_bits(), std::sync::atomic::Ordering::Relaxed);
    }

    pub fn sample_rate(&self) -> f64 {
        f64::from_bits(self.sample_rate_bits.load(std::sync::atomic::Ordering::Relaxed))
    }

    /// 按采样率决定要不要留这一条。采样判定在锁外完成，热路径几乎零成本。
    pub fn record(&self, row: Value) {
        let rate = self.sample_rate();
        if rate <= 0.0 || rand::random::<f64>() >= rate {
            return;
        }
        let mut rows = self.rows.lock().unwrap();
        if rows.len() == self.cap {
            rows.pop_front();
        }
        rows.push_back(row);
    }

    pub fn drain(&self, max: usize) -> Vec<Value> {
        let mut rows = self.rows.lock().unwrap();
        let n = rows.len().min(max);
        rows.drain(..n).collect()
    }

    pub fn len(&self) -> usize {
        self.rows.lock().unwrap().len()
    }
}

// ─────────────────────────── 并发连接限制 ───────────────────────────

const LIMITER_SHARDS: usize = 64;

/// 单 IP + 全局并发上限。全局上限用于保护进程本身（accept 队列 + 连接槽），
/// 单 IP 上限用于让单个源地址无法独占所有槽位。
pub struct ConnLimiter {
    max_per_ip: usize,
    max_total: usize,
    total: AtomicUsize,
    shards: Vec<Mutex<HashMap<IpKey, u32>>>,
    shard_cap: usize,
}

pub struct ConnGuard {
    limiter: Arc<ConnLimiter>,
    key: IpKey,
    tracked: bool,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.limiter.total.fetch_sub(1, Ordering::Relaxed);
        if self.tracked {
            self.limiter.release(self.key);
        }
    }
}

impl ConnLimiter {
    pub fn new(max_per_ip: usize, max_total: usize, max_tracked_ips: usize) -> Self {
        let shard_cap = (max_tracked_ips / LIMITER_SHARDS).max(32);
        ConnLimiter {
            max_per_ip: max_per_ip.max(1),
            max_total: max_total.max(1),
            total: AtomicUsize::new(0),
            shards: (0..LIMITER_SHARDS).map(|_| Mutex::new(HashMap::new())).collect(),
            shard_cap,
        }
    }

    pub fn active_total(&self) -> usize {
        self.total.load(Ordering::Relaxed)
    }

    pub fn try_acquire(self: &Arc<Self>, ip: IpAddr) -> Option<ConnGuard> {
        // 全局上限：用 fetch_update 避免超额
        let ok = self
            .total
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                if cur < self.max_total {
                    Some(cur + 1)
                } else {
                    None
                }
            })
            .is_ok();
        if !ok {
            return None;
        }
        let key = IpKey::from_addr(ip);
        let shard = &self.shards[shard_of(key)];
        let mut map = shard.lock().unwrap();
        if let Some(c) = map.get_mut(&key) {
            if *c as usize >= self.max_per_ip {
                self.total.fetch_sub(1, Ordering::Relaxed);
                return None;
            }
            *c += 1;
            return Some(ConnGuard { limiter: self.clone(), key, tracked: true });
        }
        if map.len() >= self.shard_cap {
            // 表满：清掉已归零的条目；仍满则放弃「跟踪这个新 IP」，只受全局上限约束
            map.retain(|_, c| *c > 0);
            if map.len() >= self.shard_cap {
                return Some(ConnGuard { limiter: self.clone(), key, tracked: false });
            }
        }
        map.insert(key, 1);
        Some(ConnGuard { limiter: self.clone(), key, tracked: true })
    }

    fn release(&self, key: IpKey) {
        let shard = &self.shards[shard_of(key)];
        let mut map = shard.lock().unwrap();
        if let Some(c) = map.get_mut(&key) {
            if *c <= 1 {
                map.remove(&key);
            } else {
                *c -= 1;
            }
        }
    }
}

fn shard_of(k: IpKey) -> usize {
    let v = k.raw() as u64;
    let h = (v ^ (v >> 29)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    ((h >> 32) as usize) % LIMITER_SHARDS
}

// ─────────────────────────── 应用状态 ───────────────────────────

pub struct AppState {
    pub cfg: Config,
    pub rpc: RpcClient,
    pub bans: Arc<BanState>,
    pub anomaly: Arc<AnomalyDetector>,
    pub sites: ArcSwap<SiteTable>,
    pub rules: ArcSwap<RuleTable>,
    pub waf: ArcSwap<WafEngine>,
    pub cache_rules: ArcSwap<CacheRuleTable>,
    pub cache: Arc<ResponseCache>,
    pub certs: ArcSwap<CertStore>,
    pub metrics: Arc<Metrics>,
    pub traffic: TrafficCollector,
    pub traffic_log: TrafficLogCollector,
    pub limiter: Arc<ConnLimiter>,
    pub client: HttpClient,
    pub started_at: i64,
}

impl AppState {
    /// 从 sqlite 服务拉配置并热替换（失败保留旧配置，不中断数据面）
    pub async fn reload_config(&self) {
        match self.rpc.call_ok("site.list", Value::Null).await {
            Ok(v) => {
                let rows = v.get("items").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                self.sites.store(Arc::new(SiteTable::build(&rows)));
            }
            Err(e) => tracing::warn!("加载站点配置失败：{e}"),
        }
        match self.rpc.call_ok("rule.list", Value::Null).await {
            Ok(v) => {
                let rows = v.get("items").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                self.rules.store(Arc::new(RuleTable::build(&rows)));
            }
            Err(e) => tracing::warn!("加载规则失败：{e}"),
        }
        match self.rpc.call_ok("waf.list", Value::Null).await {
            Ok(v) => {
                let rows = v.get("items").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                let (engine, warnings) = WafEngine::compile(&rows);
                for w in warnings {
                    tracing::warn!("{w}");
                }
                self.waf.store(Arc::new(engine));
            }
            Err(e) => tracing::warn!("加载 WAF 规则失败：{e}"),
        }
        match self.rpc.call_ok("cacheRule.list", Value::Null).await {
            Ok(v) => {
                let rows = v.get("items").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                let table = CacheRuleTable::build(&rows);
                tracing::info!("缓存规则已加载：{} 条", table.len());
                self.cache_rules.store(Arc::new(table));
            }
            Err(e) => tracing::warn!("加载缓存规则失败：{e}"),
        }
        match self.rpc.call_ok("cert.list", Value::Null).await {
            Ok(v) => {
                let rows = v.get("items").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                let mut records = Vec::with_capacity(rows.len());
                for r in rows {
                    match serde_json::from_value::<CertRecord>(r) {
                        Ok(rec) => records.push(rec),
                        Err(e) => tracing::warn!("证书记录解析失败：{e}"),
                    }
                }
                let (store, warnings) = CertStore::build(&records, now_secs());
                for w in warnings {
                    tracing::warn!("{w}");
                }
                tracing::info!("证书表已加载：{} 张", store.len());
                self.certs.store(Arc::new(store));
            }
            Err(e) => tracing::warn!("加载证书失败：{e}"),
        }
        // 流量明细采样率：面板配置优先，缺省沿用启动配置
        match self.rpc.call_ok("appConfig.get", Value::Null).await {
            Ok(v) => {
                // null/空串 = 用户未在面板设置过，沿用启动配置（rp.json / 环境变量优先）
                let configured = v
                    .get("trafficLogSampleRate")
                    .or_else(|| v.get("traffic_log_sample_rate"))
                    .and_then(|x| {
                        x.as_f64()
                            .or_else(|| x.as_str().filter(|s| !s.is_empty()).and_then(|s| s.parse::<f64>().ok()))
                    });
                if let Some(rate) = configured {
                    let rate = rate.clamp(0.0, 1.0);
                    if (rate - self.traffic_log.sample_rate()).abs() > f64::EPSILON {
                        self.traffic_log.set_sample_rate(rate);
                        tracing::info!("流量采样率已更新（面板配置）：{rate}");
                    }
                }
            }
            Err(e) => tracing::warn!("加载流量采样率失败：{e}"),
        }
    }
}

/// 热更新的证书解析器：每次 TLS 握手读取当前 `ArcSwap<CertStore>` 快照，
/// 面板上传/删除证书后无需重启引擎即可生效。
pub struct HotCertResolver {
    state: Arc<AppState>,
}

impl std::fmt::Debug for HotCertResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HotCertResolver").field("certs", &self.state.certs.load().len()).finish()
    }
}

impl HotCertResolver {
    pub fn new(state: Arc<AppState>) -> Self {
        HotCertResolver { state }
    }
}

impl rustls::server::ResolvesServerCert for HotCertResolver {
    fn resolve(&self, hello: rustls::server::ClientHello<'_>) -> Option<Arc<rustls::sign::CertifiedKey>> {
        self.state.certs.load().resolve(hello.server_name())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn site_matching_priority() {
        let rows = vec![
            json!({"id":"a","name":"exact","enabled":true,"serverNames":"a.test,b.test","targetHost":"up1","targetPort":443}),
            json!({"id":"b","name":"wild","enabled":true,"serverNames":"*.wild.test","targetHost":"up2","targetPort":443}),
            json!({"id":"c","name":"fallback","enabled":true,"serverNames":"","targetHost":"up3","targetPort":80}),
        ];
        let t = SiteTable::build(&rows);
        assert_eq!(t.match_host("A.TEST:8080").unwrap().id, "a");
        assert_eq!(t.match_host("x.wild.test").unwrap().id, "b");
        assert_eq!(t.match_host("unknown.test").unwrap().id, "c");
    }

    #[test]
    fn rule_matching() {
        let rows = vec![
            json!({"id":"r1","siteId":"s1","enabled":true,"matchPath":"/admin","matchMethod":"","action":"block"}),
            json!({"id":"r2","siteId":"","enabled":true,"matchPath":"/api/v2","matchMethod":"POST","action":"redirect","target":"/v3"}),
        ];
        let t = RuleTable::build(&rows);
        assert_eq!(t.find("s1", "GET", "/admin/x").unwrap().action, "block");
        assert!(t.find("s2", "GET", "/admin/x").is_none());
        assert_eq!(t.find("s9", "post", "/api/v2/foo").unwrap().action, "redirect");
        assert!(t.find("s9", "GET", "/api/v2/foo").is_none());
    }

    #[test]
    fn limiter_enforces_per_ip_and_total() {
        let lim = Arc::new(ConnLimiter::new(2, 3, 1000));
        let ip1: IpAddr = "1.1.1.1".parse().unwrap();
        let ip2: IpAddr = "2.2.2.2".parse().unwrap();
        let g1 = lim.try_acquire(ip1).unwrap();
        let g2 = lim.try_acquire(ip1).unwrap();
        assert!(lim.try_acquire(ip1).is_none(), "单 IP 超限应拒绝");
        let g3 = lim.try_acquire(ip2).unwrap();
        assert!(lim.try_acquire(ip2).is_none(), "全局上限应拒绝");
        assert_eq!(lim.active_total(), 3);
        drop(g1);
        assert_eq!(lim.active_total(), 2);
        assert!(lim.try_acquire(ip1).is_some(), "释放后应可再获取");
        drop((g2, g3));
    }

    #[test]
    fn traffic_log_sampling_cap_and_drain() {
        let off = TrafficLogCollector::new(0.0, 16);
        for _ in 0..100 {
            off.record(json!({"ip": "1.1.1.1"}));
        }
        assert_eq!(off.len(), 0, "采样率为 0 时不应留明细");

        let all = TrafficLogCollector::new(1.0, 8);
        for i in 0..20 {
            all.record(json!({"n": i}));
        }
        assert_eq!(all.len(), 8, "超出容量应丢最旧的");
        let first = all.drain(3);
        assert_eq!(first.len(), 3);
        assert_eq!(first[0]["n"], 12);
        assert_eq!(all.len(), 5);
        assert_eq!(all.drain(100).len(), 5);
    }

    #[test]
    fn traffic_collector_drains() {
        let c = TrafficCollector::default();
        c.record("s1", 200, 10, 100, false);
        c.record("s1", 200, 5, 50, false);
        c.record("s1", 404, 0, 10, true);
        let items = c.drain();
        assert_eq!(items.len(), 2);
        let ok = items.iter().find(|i| i["status"] == 200).unwrap();
        assert_eq!(ok["requests"], 2);
        assert_eq!(ok["bytes_out"], 150);
        assert!(c.drain().is_empty());
    }
}
