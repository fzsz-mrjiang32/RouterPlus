use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use sqlx::SqlitePool;
use tokio::sync::mpsc;

use crate::store::{self, TrafficInsert};

/// 12 位十六进制追踪号：够短，能贴进日志与响应头，不引入 UUID 依赖。
pub fn new_trace_id() -> String {
    format!("{:012x}", rand::random::<u64>() & 0xffff_ffff_ffff)
}

/// 数据面每处理完一个请求发一条事件；后台任务批量落库（聚合必写，明细按采样率）。
#[derive(Clone, Debug)]
pub struct TrafficEvent {
    pub ts: i64,
    pub ip: IpAddr,
    pub method: String,
    pub host: String,
    pub path: String,
    pub query: String,
    pub status: u16,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub duration_ms: u64,
    pub site_id: Option<i64>,
    pub blocked: bool,
    pub ua: String,
    /// 命中的规则 id（NULL = 没命中）
    pub rule_id: Option<i64>,
    /// WebSocket/Upgrade 会话（时长按断开时间算）
    pub ws: bool,
    /// 入口地址 scheme://host（谁进来）
    pub proxy_addr: String,
    /// TLS 协商版本（http 为空）
    pub tls_version: String,
    /// hit | miss | bypass
    pub cache_status: String,
    /// 边缘压缩算法（gzip / br），未压缩为空
    pub compressed: String,
    /// 回源耗时（毫秒）
    pub upstream_ms: u64,
    /// 单请求追踪号
    pub trace_id: String,
    /// 由哪条流量重放而来
    pub replayed_from: Option<i64>,
    /// ISO-3166 alpha-2；空 = unknown
    pub country: String,
    /// 自治系统号；0 = unknown
    pub asn: i64,
    /// 爬虫评分 0–100
    pub bot_score: i32,
    /// 证据层内容（只在采样命中时落库）
    pub detail: Option<DetailPayload>,
}

/// 证据层：请求头 / 响应头 / 响应体片段 / 分阶段耗时。
/// 头与耗时是 JSON 字符串，body 已截断；敏感头在采集时就打码（C7.2）。
#[derive(Clone, Debug, Default)]
pub struct DetailPayload {
    /// 地理与评分分项（JSON）：{country, asn, asnOrg, unknown, botScore, botComponents}
    pub geo: String,
    pub req_headers: String,
    pub resp_headers: String,
    pub resp_body: String,
    pub timings: String,
    /// 规则匹配链（JSON）
    pub rule_trace: String,
    /// 可回放的文本请求体
    pub req_body: String,
    /// 请求体是否被采集（用于回放时区分「空体」与「没采到」）
    pub req_body_captured: bool,
}

pub fn channel(capacity: usize) -> (mpsc::Sender<TrafficEvent>, mpsc::Receiver<TrafficEvent>) {
    mpsc::channel(capacity)
}

/// 统一的投递入口：队列满或通道关闭都计数，绝不静默丢。
/// 背压会拖慢数据面，所以这里选择「丢弃 + 指标」，让运维能从
/// `rp_traffic_dropped_total` 看到掉了多少。
pub fn emit(
    tx: &mpsc::Sender<TrafficEvent>,
    metrics: &crate::metrics::Metrics,
    event: TrafficEvent,
) {
    if let Err(e) = tx.try_send(event) {
        let dropped = metrics.traffic_dropped.fetch_add(1, Ordering::Relaxed) + 1;
        if dropped == 1 || dropped.is_multiple_of(1000) {
            tracing::warn!("流量事件被丢弃（累计 {dropped}）：{e}");
        }
    }
}

/// 后台写入任务：每 300ms 或攒够 200 条落一次库，避免每个请求都碰 SQLite。
/// 写入队列的排水手柄：优雅退出时等它归零，确认所有事件都落库。
#[derive(Clone, Debug, Default)]
pub struct WriterHandle {
    pending: Arc<std::sync::atomic::AtomicUsize>,
}

impl WriterHandle {
    pub fn pending(&self) -> usize {
        self.pending.load(Ordering::Relaxed)
    }

    /// 等待队列与批次都清空；超时返回仍未落库的条数。
    pub async fn wait_idle(&self, timeout: Duration) -> usize {
        let deadline = tokio::time::Instant::now() + timeout;
        while self.pending() > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        self.pending()
    }
}

pub fn spawn_writer(
    pool: SqlitePool,
    mut rx: mpsc::Receiver<TrafficEvent>,
    sample_rate: Arc<AtomicU64>,
) -> WriterHandle {
    let pending = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let handle = WriterHandle {
        pending: pending.clone(),
    };
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(300));
        let mut batch: Vec<TrafficEvent> = Vec::with_capacity(256);
        loop {
            tokio::select! {
                ev = rx.recv() => match ev {
                    Some(e) => {
                        pending.fetch_add(1, Ordering::Relaxed);
                        batch.push(e);
                        if batch.len() >= 200 {
                            let n = batch.len();
                            flush(&pool, &mut batch, &sample_rate).await;
                            pending.fetch_sub(n, Ordering::Relaxed);
                        }
                    }
                    None => {
                        flush(&pool, &mut batch, &sample_rate).await;
                        pending.store(0, Ordering::Relaxed);
                        break;
                    }
                },
                _ = ticker.tick() => {
                    if !batch.is_empty() {
                        let n = batch.len();
                        flush(&pool, &mut batch, &sample_rate).await;
                        pending.fetch_sub(n, Ordering::Relaxed);
                    }
                }
            }
        }
    });
    handle
}

async fn flush(pool: &SqlitePool, batch: &mut Vec<TrafficEvent>, sample_rate: &AtomicU64) {
    if batch.is_empty() {
        return;
    }
    let sample_rate = f64::from_bits(sample_rate.load(Ordering::Relaxed));
    let events = std::mem::take(batch);

    // 聚合必写（按分钟 + 站点 + 状态码分组）
    for e in &events {
        let minute = e.ts / 60;
        let class = (e.status / 100) as i64;
        if let Err(err) = store::add_traffic_agg(
            pool,
            minute,
            e.site_id.unwrap_or(0),
            class,
            e.bytes_in as i64,
            e.bytes_out as i64,
        )
        .await
        {
            tracing::warn!("聚合写入失败：{err}");
        }
    }

    // 明细按采样率写
    for (i, e) in events.iter().enumerate() {
        if sample_rate >= 1.0 || pseudo_rand(i, e.ts) < sample_rate {
            let insert = TrafficInsert {
                ts: e.ts,
                ip: e.ip.to_string(),
                method: e.method.clone(),
                host: e.host.clone(),
                path: e.path.clone(),
                query: e.query.clone(),
                status: e.status as i64,
                bytes_in: e.bytes_in as i64,
                bytes_out: e.bytes_out as i64,
                duration_ms: e.duration_ms as i64,
                site_id: e.site_id,
                blocked: e.blocked,
                ua: e.ua.clone(),
                rule_id: e.rule_id,
                ws: e.ws,
                proxy_addr: e.proxy_addr.clone(),
                tls_version: e.tls_version.clone(),
                cache_status: e.cache_status.clone(),
                compressed: e.compressed.clone(),
                upstream_ms: e.upstream_ms as i64,
                trace_id: e.trace_id.clone(),
                replayed_from: e.replayed_from,
                country: e.country.clone(),
                asn: e.asn,
                bot_score: e.bot_score as i64,
            };
            match store::insert_traffic_log(pool, &insert).await {
                Ok(id) => {
                    if let Some(d) = &e.detail {
                        let insert = store::DetailInsert {
                            traffic_id: id,
                            geo: &d.geo,
                            req_headers: &d.req_headers,
                            resp_headers: &d.resp_headers,
                            resp_body: &d.resp_body,
                            timings: &d.timings,
                            rule_trace: &d.rule_trace,
                            req_body: &d.req_body,
                            req_body_captured: d.req_body_captured,
                        };
                        if let Err(err) = store::insert_traffic_detail(pool, &insert).await {
                            tracing::warn!("证据写入失败：{err}");
                        }
                    }
                }
                Err(err) => tracing::warn!("明细写入失败：{err}"),
            }
        }
    }
}

/// 便宜的伪随机：给采样用，避免在热路径引入全局 RNG 锁。
///
/// 两个乘数都远大于 1，必须用 `wrapping_mul`：`i` 是批次内下标（最大 199），
/// 普通乘法在 debug 构建下从第 14 条起就会触发溢出 panic，写库任务一旦 panic
/// 死亡，之后所有流量明细/聚合都不再落库（S-02）。
const PRIME_TS: u64 = 6364136223846793005;
const PRIME_IDX: u64 = 1442695040888963407;

// 编译期不变量（S-02）：两个乘数必须保持 64 位量级。
// 若有人试图「缩小常数」来消除 `i * PRIME_IDX` 的溢出，而不是改用 wrapping_mul，
// 采样分布会塌成常量并在编译期被这里拦住。（拆成两条：合并成 `&&` 会触发 clippy 的
// redundant_comparisons——PRIME_IDX 恒大于 u32::MAX 时左支永远为真。）
const _: () = assert!(
    PRIME_TS > u32::MAX as u64,
    "采样伪随机乘数必须保持 u64 量级"
);
const _: () = assert!(
    PRIME_IDX > u32::MAX as u64,
    "采样伪随机乘数必须保持 u64 量级"
);

fn pseudo_rand(i: usize, ts: i64) -> f64 {
    let mut x = (ts as u64)
        .wrapping_mul(PRIME_TS)
        .wrapping_add((i as u64).wrapping_mul(PRIME_IDX));
    x ^= x >> 33;
    x = x.wrapping_mul(0xff51afd7ed558ccd);
    x ^= x >> 33;
    (x % 100_000) as f64 / 100_000.0
}

/// 后台维护任务：清理过期封禁、清理过期流量。
pub fn spawn_maintenance(pool: SqlitePool) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(30));
        loop {
            ticker.tick().await;
            if let Err(e) = store::sweep_expired_bans(&pool).await {
                tracing::warn!("清理过期封禁失败：{e}");
            }
            if let Err(e) = store::prune_traffic(&pool, 7).await {
                tracing::warn!("清理过期流量失败：{e}");
            }
            if let Err(e) = store::prune_geo_cache(&pool, crate::geo::CACHE_TTL_SECS).await {
                tracing::warn!("清理过期 geo_cache 失败：{e}");
            }
        }
    });
}

/// 内存表的定期清理：登录限速条目 + Under Attack 令牌桶 + 挑战 nonce。
/// 这些都是「按 IP / 账号 / 请求」增长的 map，不清理会在扫描/攻击下一直涨。
pub fn spawn_housekeeping(state: Arc<crate::state::AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(600));
        loop {
            ticker.tick().await;
            state.login_limiter.prune();
            state.buckets.prune();
            state.challenges.prune();
        }
    });
}

pub fn spawn_ban_reload(state: Arc<crate::state::AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        loop {
            ticker.tick().await;
            if let Err(e) = state.reload_bans().await {
                tracing::warn!("刷新封禁表失败：{e}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> TrafficEvent {
        TrafficEvent {
            ts: 0,
            ip: "127.0.0.1".parse().unwrap(),
            method: "GET".into(),
            host: "a.local".into(),
            path: "/".into(),
            query: String::new(),
            status: 200,
            bytes_in: 0,
            bytes_out: 0,
            duration_ms: 0,
            site_id: None,
            blocked: false,
            ua: String::new(),
            rule_id: None,
            ws: false,
            proxy_addr: "http://a.local".into(),
            tls_version: String::new(),
            cache_status: "bypass".into(),
            compressed: String::new(),
            upstream_ms: 0,
            trace_id: "t".into(),
            replayed_from: None,
            country: String::new(),
            asn: 0,
            bot_score: 0,
            detail: None,
        }
    }

    #[tokio::test]
    async fn queue_full_is_counted_not_silent() {
        let (tx, _rx) = channel(1);
        let metrics = crate::metrics::Metrics::default();
        emit(&tx, &metrics, sample());
        emit(&tx, &metrics, sample()); // 队列已满
        assert_eq!(
            metrics.traffic_dropped.load(Ordering::Relaxed),
            1,
            "满队列必须计数"
        );
    }

    #[tokio::test]
    async fn closed_channel_is_counted() {
        let (tx, rx) = channel(1);
        drop(rx);
        let metrics = crate::metrics::Metrics::default();
        emit(&tx, &metrics, sample());
        assert_eq!(metrics.traffic_dropped.load(Ordering::Relaxed), 1);
    }

    /// S-02：批次内下标乘上大常数会溢出 u64；采样判定必须用 wrapping 乘法，
    /// 否则 debug 构建下写库任务第一天就 panic 死亡。
    #[test]
    fn sample_rate_below_one_does_not_panic_on_large_batches() {
        let ts = 1_735_200_000i64;
        for i in 0..200usize {
            let v = pseudo_rand(i, ts);
            assert!(
                (0.0..1.0).contains(&v),
                "采样值必须落在 [0,1)，实际 {v}（i={i}）"
            );
        }
        // 采样率 0.05 时，200 条批次应当有命中也有不命中（不是恒真/恒假）
        let hits = (0..200usize).filter(|i| pseudo_rand(*i, ts) < 0.05).count();
        assert!((1..200).contains(&hits), "采样分布异常，命中 {hits} 条");
    }

    /// 同一批次内不同下标要能取到不同的值，否则采样会变成「全批一起落库或一起丢」。
    #[test]
    fn pseudo_rand_varies_within_batch() {
        let ts = 1_735_200_000i64;
        let first = pseudo_rand(0, ts);
        assert!(
            (1..20usize).any(|i| (pseudo_rand(i, ts) - first).abs() > f64::EPSILON),
            "批次不同下标取值必须不同"
        );
    }
}
