//! 进行中的 WebSocket/Upgrade 会话登记表（内存）。
//!
//! 目的：前端能像「探针」一样看到当前活着的连接、实时字节数与已存活时长；
//! 会话断开时把它折算成一条 `traffic_logs`（`ws = 1`，时长按断开时间算）。
//! 落库仍走流量写队列，不在隧道热路径上碰 SQLite。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use crate::models::WsSessionInfo;
use crate::store::now;

pub struct WsSession {
    pub id: u64,
    pub host: String,
    pub path: String,
    pub ip: String,
    pub ua: String,
    pub site_id: Option<i64>,
    pub started: Instant,
    /// 客户端 → 上游（与拷贝任务共享，前端轮询能读到实时值）
    pub up: Arc<AtomicU64>,
    /// 上游 → 客户端
    pub down: Arc<AtomicU64>,
}

#[derive(Default)]
struct Inner {
    sessions: Mutex<BTreeMap<u64, Arc<WsSession>>>,
    seq: AtomicU64,
}

/// 句柄：内部 `Arc`，可以便宜地 clone 进后台任务（隧道关闭时要回写日志）。
#[derive(Clone, Default)]
pub struct WsRegistry {
    inner: Arc<Inner>,
}

impl WsRegistry {
    pub fn open(
        &self,
        host: &str,
        path: &str,
        ip: &str,
        ua: &str,
        site_id: Option<i64>,
    ) -> Arc<WsSession> {
        let id = self.inner.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let session = Arc::new(WsSession {
            id,
            host: host.to_string(),
            path: path.to_string(),
            ip: ip.to_string(),
            ua: ua.to_string(),
            site_id,
            started: Instant::now(),
            up: Arc::new(AtomicU64::new(0)),
            down: Arc::new(AtomicU64::new(0)),
        });
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, session.clone());
        session
    }

    pub fn close(&self, id: u64) {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    pub fn len(&self) -> usize {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 快照：最新建立的会话排在前面（前端把它置顶）。
    pub fn snapshot(&self) -> Vec<WsSessionInfo> {
        let mut out: Vec<WsSessionInfo> = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|s| {
                let elapsed = s.started.elapsed();
                WsSessionInfo {
                    id: s.id as i64,
                    host: s.host.clone(),
                    path: s.path.clone(),
                    ip: s.ip.clone(),
                    ua: s.ua.clone(),
                    site_id: s.site_id,
                    started_at: now() - elapsed.as_secs() as i64,
                    elapsed_ms: elapsed.as_millis() as i64,
                    bytes_in: s.up.load(Ordering::Relaxed) as i64,
                    bytes_out: s.down.load(Ordering::Relaxed) as i64,
                }
            })
            .collect();
        out.sort_by_key(|s| std::cmp::Reverse(s.id));
        out
    }
}
