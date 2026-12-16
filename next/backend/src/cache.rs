use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use bytes::Bytes;

#[derive(Clone)]
pub struct CacheEntry {
    pub status: StatusCode,
    pub headers: Vec<(HeaderName, HeaderValue)>,
    pub body: Bytes,
    pub stored: Instant,
    pub expires: Instant,
    /// 响应 `Vary` 声明的请求头及其入缓存时的取值；命中前必须与当前请求一致。
    pub vary: Vec<(HeaderName, Option<HeaderValue>)>,
}

impl CacheEntry {
    /// 当前请求是否与入缓存时的变体一致（`Vary` 语义）。
    pub fn vary_matches(&self, req: &HeaderMap) -> bool {
        self.vary
            .iter()
            .all(|(name, want)| req.get(name) == want.as_ref())
    }

    pub fn is_fresh(&self, now: Instant) -> bool {
        self.expires > now
    }

    pub fn age_secs(&self, now: Instant) -> u64 {
        now.saturating_duration_since(self.stored).as_secs()
    }
}

/// 进程内响应缓存：只存完整可缓冲的匿名 GET 响应（有上限，按过期时间清理）。
pub struct Cache {
    inner: RwLock<HashMap<String, CacheEntry>>,
    max_entries: usize,
}

impl Cache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
            max_entries: max_entries.max(1),
        }
    }

    pub fn get(&self, key: &str) -> Option<CacheEntry> {
        let guard = self.inner.read().ok()?;
        let entry = guard.get(key)?;
        if entry.is_fresh(Instant::now()) {
            Some(entry.clone())
        } else {
            None
        }
    }

    pub fn insert(&self, key: String, entry: CacheEntry) {
        let Ok(mut guard) = self.inner.write() else {
            return;
        };
        let now = Instant::now();
        if guard.len() >= self.max_entries && !guard.contains_key(&key) {
            guard.retain(|_, v| v.is_fresh(now));
            while guard.len() >= self.max_entries {
                let Some(first) = guard.keys().next().cloned() else {
                    break;
                };
                guard.remove(&first);
            }
        }
        guard.insert(key, entry);
    }

    pub fn clear(&self) -> usize {
        let Ok(mut guard) = self.inner.write() else {
            return 0;
        };
        let n = guard.len();
        guard.clear();
        n
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn len(&self) -> usize {
        let Ok(guard) = self.inner.read() else {
            return 0;
        };
        let now = Instant::now();
        guard.values().filter(|v| v.is_fresh(now)).count()
    }
}

pub fn ttl(duration: Duration) -> Instant {
    Instant::now() + duration
}
