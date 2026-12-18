//! 登录限速：按「IP」与「账号」两个维度计数，失败累计到阈值后指数退避锁定。
//!
//! 单进程内存实现：进程重启即清零，够用于挡住在线撞库；跨进程共享要另做持久化，
//! 但 rp 是单实例数据面，这里不做额外抽象。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// 窗口内允许的失败次数
    pub max_attempts: u32,
    /// 计数窗口
    pub window: Duration,
    /// 首次锁定时长，之后每次再触发翻倍
    pub lock_base: Duration,
    /// 锁定时长上限
    pub lock_max: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_attempts: 5,
            window: Duration::from_secs(300),
            lock_base: Duration::from_secs(60),
            lock_max: Duration::from_secs(1800),
        }
    }
}

#[derive(Debug, Default)]
struct Entry {
    failures: u32,
    window_start: Option<Instant>,
    locked_until: Option<Instant>,
    lock_streak: u32,
    last_seen: Option<Instant>,
}

/// 限速器：`check` 在验口令前调用，`fail` / `success` 在结果出来后调用。
#[derive(Debug)]
pub struct LoginLimiter {
    /// 阈值可热改（设置页保存后立刻按新阈值判定）
    limits: ArcSwap<Limits>,
    entries: Mutex<HashMap<String, Entry>>,
}

impl LoginLimiter {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits: ArcSwap::from_pointee(limits),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// 换阈值：已累计的失败次数保留，下一次 `check/fail` 就按新阈值算。
    pub fn set_limits(&self, limits: Limits) {
        self.limits.store(Arc::new(limits));
    }

    fn limits(&self) -> Arc<Limits> {
        self.limits.load_full()
    }

    /// 还能试吗？被锁则返回剩余秒数。
    pub fn retry_after(&self, key: &str) -> Option<u64> {
        let mut guard = self.entries.lock().ok()?;
        let entry = guard.get_mut(key)?;
        let now = Instant::now();
        entry.last_seen = Some(now);
        match entry.locked_until {
            Some(until) if until > now => Some(until.duration_since(now).as_secs().max(1)),
            _ => None,
        }
    }

    /// 记一次失败；返回本次失败后是否进入锁定。
    pub fn fail(&self, key: &str) {
        let Ok(mut guard) = self.entries.lock() else {
            return;
        };
        let limits = self.limits();
        let now = Instant::now();
        let entry = guard.entry(key.to_string()).or_default();
        entry.last_seen = Some(now);
        // 窗口过期就重新计数，避免长时间低频失败也被累计
        let expired = entry
            .window_start
            .map(|start| now.duration_since(start) > limits.window)
            .unwrap_or(true);
        if expired {
            entry.window_start = Some(now);
            entry.failures = 0;
            if entry.locked_until.map(|until| until <= now).unwrap_or(true) {
                entry.lock_streak = 0;
            }
        }
        entry.failures = entry.failures.saturating_add(1);
        if entry.failures >= limits.max_attempts {
            entry.failures = 0;
            entry.window_start = Some(now);
            entry.lock_streak = entry.lock_streak.saturating_add(1);
            let factor = 1u32 << (entry.lock_streak - 1).min(5);
            let lock = (limits.lock_base * factor).min(limits.lock_max);
            entry.locked_until = Some(now + lock);
        }
    }

    /// 登录成功：清空该 key 的失败与锁定。
    pub fn success(&self, key: &str) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.remove(key);
        }
    }

    /// 顺手清理长期不活跃的条目，避免被随机账号名撑大。
    pub fn prune(&self) {
        self.prune_at(Instant::now())
    }

    fn prune_at(&self, now: Instant) {
        let Ok(mut guard) = self.entries.lock() else {
            return;
        };
        let limits = self.limits();
        let idle = limits.window.max(limits.lock_max) * 2;
        guard.retain(|_, e| {
            e.locked_until.map(|u| u > now).unwrap_or(false)
                || e.last_seen
                    .map(|s| now.duration_since(s) < idle)
                    .unwrap_or(false)
        });
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().map(|g| g.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limiter() -> LoginLimiter {
        LoginLimiter::new(Limits {
            max_attempts: 3,
            window: Duration::from_secs(60),
            lock_base: Duration::from_secs(10),
            lock_max: Duration::from_secs(40),
        })
    }

    #[test]
    fn locks_after_threshold_and_backs_off() {
        let l = limiter();
        for _ in 0..2 {
            l.fail("ip:1.2.3.4");
            assert!(l.retry_after("ip:1.2.3.4").is_none());
        }
        l.fail("ip:1.2.3.4");
        let first = l.retry_after("ip:1.2.3.4").unwrap();
        assert!(first > 0 && first <= 10);
        // 再撞一次阈值，锁定时长翻倍
        for _ in 0..3 {
            l.fail("ip:1.2.3.4");
        }
        assert!(l.retry_after("ip:1.2.3.4").unwrap() > first);
    }

    #[test]
    fn prune_drops_inactive_entries_including_locked_ones() {
        let l = limiter(); // window 60s / lock_base 10s / lock_max 40s
        for _ in 0..3 {
            l.fail("user:a");
        }
        l.fail("user:idle");
        assert_eq!(l.len(), 2);

        // 5 秒后：锁还没到期、条目都活跃，全部保留
        l.prune_at(Instant::now() + Duration::from_secs(5));
        assert_eq!(l.len(), 2, "活跃/锁定中的条目不能被清掉");

        // 200 秒后：锁早已到期、也超过空闲阈值（120s），全部淘汰
        l.prune_at(Instant::now() + Duration::from_secs(200));
        assert_eq!(l.len(), 0);
    }

    #[test]
    fn prune_handles_high_cardinality_usernames() {
        let l = limiter();
        for i in 0..500 {
            l.fail(&format!("user:random-{i}"));
        }
        assert_eq!(l.len(), 500);
        l.prune_at(Instant::now() + Duration::from_secs(200));
        assert_eq!(l.len(), 0, "随机账号名不能把内存一直撑大");
    }

    #[test]
    fn success_clears_state() {
        let l = limiter();
        for _ in 0..3 {
            l.fail("user:admin");
        }
        assert!(l.retry_after("user:admin").is_some());
        l.success("user:admin");
        assert!(l.retry_after("user:admin").is_none());
    }
}
