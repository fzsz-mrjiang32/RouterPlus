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
    /// 证据层内容（只在采样命中时落库）
    pub detail: Option<DetailPayload>,
}

/// 证据层：请求头 / 响应头 / 响应体片段 / 分阶段耗时。
/// 头与耗时是 JSON 字符串，body 已截断；敏感头在采集时就打码（C7.2）。
#[derive(Clone, Debug, Default)]
pub struct DetailPayload {
    pub req_headers: String,
    pub resp_headers: String,
    pub resp_body: String,
    pub timings: String,
}

pub fn channel(capacity: usize) -> (mpsc::Sender<TrafficEvent>, mpsc::Receiver<TrafficEvent>) {
    mpsc::channel(capacity)
}

/// 后台写入任务：每 300ms 或攒够 200 条落一次库，避免每个请求都碰 SQLite。
pub fn spawn_writer(
    pool: SqlitePool,
    mut rx: mpsc::Receiver<TrafficEvent>,
    sample_rate: Arc<AtomicU64>,
) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(300));
        let mut batch: Vec<TrafficEvent> = Vec::with_capacity(256);
        loop {
            tokio::select! {
                ev = rx.recv() => match ev {
                    Some(e) => {
                        batch.push(e);
                        if batch.len() >= 200 {
                            flush(&pool, &mut batch, &sample_rate).await;
                        }
                    }
                    None => {
                        flush(&pool, &mut batch, &sample_rate).await;
                        break;
                    }
                },
                _ = ticker.tick() => {
                    if !batch.is_empty() {
                        flush(&pool, &mut batch, &sample_rate).await;
                    }
                }
            }
        }
    });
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
            };
            match store::insert_traffic_log(pool, &insert).await {
                Ok(id) => {
                    if let Some(d) = &e.detail {
                        if let Err(err) = store::insert_traffic_detail(
                            pool,
                            id,
                            &d.req_headers,
                            &d.resp_headers,
                            &d.resp_body,
                            &d.timings,
                        )
                        .await
                        {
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
fn pseudo_rand(i: usize, ts: i64) -> f64 {
    let mut x = (ts as u64)
        .wrapping_mul(6364136223846793005)
        .wrapping_add(i as u64 * 1442695040888963407);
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
