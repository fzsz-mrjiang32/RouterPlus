use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::RwLock;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use bytes::Bytes;

/// 单个 Vary 变体的上限：再涨就按最早的淘汰，避免一个 URL 被 Accept-* 撑爆内存。
const MAX_VARIANTS_PER_KEY: usize = 16;

#[derive(Clone)]
pub struct CacheEntry {
    pub status: StatusCode,
    pub headers: Vec<(HeaderName, HeaderValue)>,
    pub body: Bytes,
    pub stored: Instant,
    pub expires: Instant,
}

impl CacheEntry {
    pub fn is_fresh(&self, now: Instant) -> bool {
        self.expires > now
    }

    pub fn age_secs(&self, now: Instant) -> u64 {
        now.saturating_duration_since(self.stored).as_secs()
    }
}

/// 一个 URL 对应一组变体：变体维度由响应 `Vary` 决定。
struct Slot {
    vary: Vec<HeaderName>,
    variants: HashMap<String, CacheEntry>,
}

/// 进程内响应缓存：只存完整可缓冲的匿名 GET 响应（有上限，按过期时间清理）。
pub struct Cache {
    inner: RwLock<HashMap<String, Slot>>,
    /// 条目上限由设置页热改，所以用原子量而不是普通字段
    max_entries: AtomicUsize,
}

impl Cache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
            max_entries: AtomicUsize::new(max_entries.max(1)),
        }
    }

    /// 热调容量：上限调小就立刻按「最早的条目先走」淘汰，不等到下次写入。
    pub fn set_max_entries(&self, max_entries: usize) {
        let max = max_entries.max(1);
        self.max_entries.store(max, Ordering::Relaxed);
        let Ok(mut guard) = self.inner.write() else {
            return;
        };
        while total_variants(&guard) > max {
            let Some(first) = guard.keys().next().cloned() else {
                break;
            };
            guard.remove(&first);
        }
    }

    /// 按当前请求取与 `Vary` 变体匹配的条目。
    pub fn get(&self, key: &str, req: &HeaderMap) -> Option<CacheEntry> {
        let guard = self.inner.read().ok()?;
        let slot = guard.get(key)?;
        let vkey = variant_key(&slot.vary, req);
        let entry = slot.variants.get(&vkey)?;
        if entry.is_fresh(Instant::now()) {
            Some(entry.clone())
        } else {
            None
        }
    }

    /// 写入一个新变体；`vary` 为空表示该响应不区分请求头。
    pub fn insert(&self, key: String, vary: Vec<HeaderName>, req: &HeaderMap, entry: CacheEntry) {
        let Ok(mut guard) = self.inner.write() else {
            return;
        };
        let now = Instant::now();
        let max_entries = self.max_entries.load(Ordering::Relaxed);
        if total_variants(&guard) >= max_entries && !guard.contains_key(&key) {
            guard.retain(|_, slot| {
                slot.variants.retain(|_, v| v.is_fresh(now));
                !slot.variants.is_empty()
            });
            while total_variants(&guard) >= max_entries {
                let Some(first) = guard.keys().next().cloned() else {
                    break;
                };
                guard.remove(&first);
            }
        }
        let slot = guard.entry(key).or_insert_with(|| Slot {
            vary: vary.clone(),
            variants: HashMap::new(),
        });
        // Vary 变了（上游改了响应头）就整槽重建，否则旧变体会以错误的维度命中
        if slot.vary != vary {
            slot.vary = vary;
            slot.variants.clear();
        }
        let vkey = variant_key(&slot.vary, req);
        if slot.variants.len() >= MAX_VARIANTS_PER_KEY && !slot.variants.contains_key(&vkey) {
            if let Some(oldest) = slot
                .variants
                .iter()
                .min_by_key(|(_, v)| v.stored)
                .map(|(k, _)| k.clone())
            {
                slot.variants.remove(&oldest);
            }
        }
        slot.variants.insert(vkey, entry);
    }

    pub fn clear(&self) -> usize {
        let Ok(mut guard) = self.inner.write() else {
            return 0;
        };
        let n = total_variants(&guard);
        guard.clear();
        n
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 当前新鲜变体总数
    pub fn len(&self) -> usize {
        let Ok(guard) = self.inner.read() else {
            return 0;
        };
        let now = Instant::now();
        guard
            .values()
            .map(|s| s.variants.values().filter(|v| v.is_fresh(now)).count())
            .sum()
    }
}

fn total_variants(map: &HashMap<String, Slot>) -> usize {
    map.values().map(|s| s.variants.len()).sum()
}

/// 变体键：按 Vary 声明顺序把「头名=值」拼起来，缺头用 `\0` 占位以区分「没带」与「空值」。
fn variant_key(vary: &[HeaderName], req: &HeaderMap) -> String {
    if vary.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for name in vary {
        out.push_str(name.as_str());
        out.push('=');
        match req.get(name) {
            Some(v) => out.push_str(&String::from_utf8_lossy(v.as_bytes())),
            None => out.push('\u{0}'),
        }
        out.push('\u{1f}');
    }
    out
}

pub fn ttl(duration: Duration) -> Instant {
    Instant::now() + duration
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "text/plain";

    fn entry(body: &str) -> CacheEntry {
        CacheEntry {
            status: StatusCode::OK,
            headers: vec![(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static(TEXT),
            )],
            body: Bytes::from(body.to_string()),
            stored: Instant::now(),
            expires: Instant::now() + Duration::from_secs(60),
        }
    }

    fn req(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    #[test]
    fn keeps_separate_variants_per_vary_value() {
        let cache = Cache::new(8);
        let vary = vec![HeaderName::from_static("accept-encoding")];
        cache.insert(
            "k".into(),
            vary.clone(),
            &req(&[("accept-encoding", "gzip")]),
            entry("gz"),
        );
        cache.insert(
            "k".into(),
            vary,
            &req(&[("accept-encoding", "br")]),
            entry("br"),
        );

        assert_eq!(
            cache
                .get("k", &req(&[("accept-encoding", "gzip")]))
                .unwrap()
                .body,
            Bytes::from("gz")
        );
        assert_eq!(
            cache
                .get("k", &req(&[("accept-encoding", "br")]))
                .unwrap()
                .body,
            Bytes::from("br")
        );
        // 没带该头的请求是另一个变体，不能拿到已有内容
        assert!(cache.get("k", &req(&[])).is_none());
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn without_vary_any_request_hits() {
        let cache = Cache::new(8);
        cache.insert("k".into(), Vec::new(), &req(&[]), entry("x"));
        assert!(cache.get("k", &req(&[("accept-language", "de")])).is_some());
    }

    #[test]
    fn changing_vary_rebuilds_slot() {
        let cache = Cache::new(8);
        cache.insert(
            "k".into(),
            vec![HeaderName::from_static("accept-language")],
            &req(&[("accept-language", "en")]),
            entry("en"),
        );
        cache.insert("k".into(), Vec::new(), &req(&[]), entry("plain"));
        assert!(cache.get("k", &req(&[("accept-language", "en")])).is_some());
        assert_eq!(cache.len(), 1);
    }
}
