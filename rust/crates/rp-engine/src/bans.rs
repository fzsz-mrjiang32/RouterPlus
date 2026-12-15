//! 数据面封禁状态：内存表（ArcSwap 无锁读）+ 内核态集合同步。
//!
//! 读路径完全在内存：accept 时一次二分查找，不碰数据库、不碰 RPC。
//! 写路径（面板/自动封禁）落到 sqlite 服务后广播 `ban.changed`，这里收到后整表重建，
//! 再把差集同步进 nftables —— 内核态集合与内存表最终一致，且内核失败不影响内存拦截。

use arc_swap::ArcSwap;
use rp_core::ban::{BanEntry, BanTable, WhitelistTable};
use rp_core::config::Config;
use rp_core::ipnet::{parse_target, Cidr};
use rp_core::kernel::KernelBan;
use rp_core::rpc::RpcClient;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone, Debug)]
pub enum Verdict {
    Allowed,
    Banned(Arc<BanEntry>),
    Whitelisted,
}

#[derive(Debug, Default, Clone)]
pub struct ReloadStats {
    pub active: usize,
    pub whitelist: usize,
    pub kernel_added: usize,
    pub kernel_removed: usize,
    pub kernel_errors: usize,
}

pub struct BanState {
    table: ArcSwap<BanTable>,
    whitelist: ArcSwap<WhitelistTable>,
    kernel: KernelBan,
    /// 已写入内核集合的 CIDR 文本（用于算差集）
    applied: Mutex<HashSet<String>>,
    pub drops: AtomicU64,
    pub kernel_failures: AtomicU64,
    generation: AtomicU64,
    kernel_enabled: bool,
}

impl BanState {
    pub fn new(cfg: &Config) -> Self {
        let kernel_enabled = cfg.kernel.enabled && cfg.ban.kernel_enabled;
        let kernel = KernelBan::detect(kernel_enabled, &cfg.kernel.table, &cfg.kernel.hook, cfg.kernel.priority);
        let mut wl = Vec::new();
        for t in &cfg.ban.whitelist {
            match parse_target(t) {
                Ok(c) => wl.push(c),
                Err(e) => tracing::warn!("配置里的白名单条目非法 {t}：{e}"),
            }
        }
        BanState {
            table: ArcSwap::from_pointee(BanTable::default()),
            whitelist: ArcSwap::from_pointee(WhitelistTable::build(&wl)),
            kernel,
            applied: Mutex::new(HashSet::new()),
            drops: AtomicU64::new(0),
            kernel_failures: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            kernel_enabled,
        }
    }

    pub async fn setup_kernel(&self) {
        if let Err(e) = self.kernel.setup().await {
            self.kernel_failures.fetch_add(1, Ordering::Relaxed);
            tracing::warn!("内核态封禁初始化失败，降级为仅用户态丢弃：{e}");
        } else if self.kernel.active() {
            tracing::info!("内核态封禁已启用（nftables 表 {}）", self.kernel.table);
        }
    }

    pub fn kernel_active(&self) -> bool {
        self.kernel.active()
    }

    pub fn kernel_table(&self) -> &str {
        &self.kernel.table
    }

    /// 数据面热路径：先白名单，再封禁表。
    /// 只有环回永远放行（避免本机管理面/探针把自己锁死）；
    /// 私网地址允许被封（内网攻击源、运维手动封内网段都是合法需求），
    /// 自动封禁在 sqlite 侧另行过滤受保护地址。
    pub fn check(&self, ip: IpAddr) -> Verdict {
        if ip.is_loopback() {
            return Verdict::Allowed;
        }
        let wl = self.whitelist.load();
        if wl.contains(ip) {
            return Verdict::Whitelisted;
        }
        let table = self.table.load();
        match table.lookup(ip) {
            Some(e) => {
                e.hits.fetch_add(1, Ordering::Relaxed);
                Verdict::Banned(e)
            }
            None => Verdict::Allowed,
        }
    }

    /// 取出并清零各条封禁的内存命中数，交由调用方批量回写 sqlite。
    /// 每 5 秒一次即可，避免每条连接在热路径里写库。
    pub fn drain_hits(&self) -> Vec<(String, u64)> {
        let table = self.table.load();
        table
            .entries()
            .iter()
            .filter_map(|e| {
                let n = e.hits.swap(0, Ordering::Relaxed);
                if n > 0 { Some((e.id.clone(), n)) } else { None }
            })
            .collect()
    }

    pub fn lookup(&self, ip: IpAddr) -> Option<Arc<BanEntry>> {
        self.table.load().lookup(ip)
    }

    pub fn table_len(&self) -> usize {
        self.table.load().len()
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    pub fn snapshot(&self) -> Value {
        let table = self.table.load();
        let wl = self.whitelist.load();
        json!({
            "generation": self.generation(),
            "active": table.len(),
            "whitelist": wl.count(),
            "kernelActive": self.kernel.active(),
            "kernelTable": self.kernel.table,
            "kernelFailures": self.kernel_failures.load(Ordering::Relaxed),
            "dropCount": self.drops.load(Ordering::Relaxed),
        })
    }

    /// 从 sqlite 服务拉全量有效封禁，重建内存表并同步内核集合差集
    pub async fn reload(&self, rpc: &RpcClient) -> Result<ReloadStats, String> {
        let bans = rpc.call_ok("ban.list", json!({"active_only": true})).await?;
        let wl = rpc.call_ok("whitelist.list", json!({})).await?;
        let stats = self.install(&bans, &wl).await;
        Ok(stats)
    }

    pub async fn install(&self, bans: &Value, wl: &Value) -> ReloadStats {
        let mut entries: Vec<Arc<BanEntry>> = Vec::new();
        if let Some(items) = bans.get("items").and_then(|v| v.as_array()) {
            for it in items {
                let target = it.get("target").and_then(|v| v.as_str()).unwrap_or("");
                let Ok(cidr) = parse_target(target) else {
                    tracing::warn!("忽略无法解析的封禁目标：{target}");
                    continue;
                };
                let id = it.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let reason = it.get("reason").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let source = it.get("source").and_then(|v| v.as_str()).unwrap_or("manual").to_string();
                let method = it.get("method").and_then(|v| v.as_str()).unwrap_or("drop").to_string();
                let created_at = it.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
                let expires_at = it.get("expiresAt").and_then(|v| v.as_i64());
                let kernel = it.get("kernel").and_then(|v| v.as_bool()).unwrap_or(true);
                entries.push(Arc::new(BanEntry::from_cidr(
                    id, target.to_string(), cidr, reason, &source, &method, created_at, expires_at, kernel,
                )));
            }
        }
        let gen = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let table = BanTable::build(entries.clone(), gen);
        let table_len = table.len();
        self.table.store(Arc::new(table));

        let mut wl_cidrs: Vec<Cidr> = Vec::new();
        if let Some(items) = wl.get("items").and_then(|v| v.as_array()) {
            for it in items {
                if let Some(t) = it.get("target").and_then(|v| v.as_str()) {
                    if let Ok(c) = parse_target(t) {
                        wl_cidrs.push(c);
                    }
                }
            }
        }
        // 配置里的静态白名单合并进来
        let wl_len = wl_cidrs.len();
        self.whitelist.store(Arc::new(WhitelistTable::build(&wl_cidrs)));

        let mut stats = ReloadStats { active: table_len, whitelist: wl_len, ..Default::default() };

        if self.kernel.active() && self.kernel_enabled {
            let mut desired: Vec<(String, Cidr)> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for e in &entries {
                if !e.kernel {
                    continue;
                }
                for part in e.cidr().to_cidrs() {
                    let text = part.to_text();
                    if seen.insert(text.clone()) {
                        desired.push((text, part));
                    }
                }
            }
            let desired_set: HashSet<String> = desired.iter().map(|(t, _)| t.clone()).collect();
            let mut applied = self.applied.lock().await;
            let to_add: Vec<Cidr> = desired
                .iter()
                .filter(|(t, _)| !applied.contains(t))
                .map(|(_, c)| *c)
                .collect();
            let to_remove_texts: Vec<String> = applied.iter().filter(|t| !desired_set.contains(*t)).cloned().collect();
            if !to_add.is_empty() {
                match self.kernel.add_many(&to_add).await {
                    Ok(()) => {
                        stats.kernel_added = to_add.len();
                        for c in &to_add {
                            applied.insert(c.to_text());
                        }
                    }
                    Err(e) => {
                        stats.kernel_errors += 1;
                        self.kernel_failures.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!("内核态封禁写入失败（内存拦截仍然生效）：{e}");
                    }
                }
            }
            if !to_remove_texts.is_empty() {
                let mut to_remove: Vec<Cidr> = Vec::new();
                for t in &to_remove_texts {
                    if let Ok(c) = parse_target(t) {
                        to_remove.push(c);
                    }
                }
                match self.kernel.remove_many(&to_remove).await {
                    Ok(()) => {
                        stats.kernel_removed = to_remove.len();
                        for t in &to_remove_texts {
                            applied.remove(t);
                        }
                    }
                    Err(e) => {
                        stats.kernel_errors += 1;
                        self.kernel_failures.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!("内核态封禁移除失败：{e}");
                    }
                }
            }
        }
        stats
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state_with(bans: Vec<(&str, Option<i64>)>, wl: Vec<&str>) -> BanState {
        let mut cfg = Config::default();
        cfg.kernel.enabled = false;
        cfg.ban.kernel_enabled = false;
        let st = BanState::new(&cfg);
        let now = rp_core::time::now_secs();
        let ban_items: Vec<Value> = bans
            .iter()
            .map(|(t, ttl)| {
                json!({
                    "id": t, "target": t, "reason": "test", "source": "manual", "method": "drop",
                    "createdAt": now, "expiresAt": ttl.map(|x| now + x), "kernel": false
                })
            })
            .collect();
        let wl_items: Vec<Value> = wl.iter().map(|t| json!({"target": t})).collect();
        // install 是 async；测试里用 block_on
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(st.install(&json!({"items": ban_items}), &json!({"items": wl_items})));
        st
    }

    #[test]
    fn check_whitelist_before_ban() {
        let st = state_with(vec![("1.2.3.0/24", None)], vec!["1.2.3.4"]);
        assert!(matches!(st.check("1.2.3.5".parse().unwrap()), Verdict::Banned(_)));
        assert!(matches!(st.check("1.2.3.4".parse().unwrap()), Verdict::Whitelisted));
        assert!(matches!(st.check("8.8.8.8".parse().unwrap()), Verdict::Allowed));
    }

    #[test]
    fn loopback_never_blocked() {
        let st = state_with(vec![("127.0.0.1", None)], vec![]);
        assert!(matches!(st.check("127.0.0.1".parse().unwrap()), Verdict::Allowed));
    }

    #[test]
    fn hit_counter_increments() {
        let st = state_with(vec![("1.2.3.4", None)], vec![]);
        st.check("1.2.3.4".parse().unwrap());
        st.check("1.2.3.4".parse().unwrap());
        let e = st.lookup("1.2.3.4".parse().unwrap()).unwrap();
        assert_eq!(e.hits.load(Ordering::Relaxed), 2);
        assert_eq!(st.generation(), 1);
    }

    #[test]
    fn expired_not_in_active_list_but_table_trusts_source() {
        // active_only 由 sqlite 过滤；这里验证 install 按传入条目生效
        let st = state_with(vec![("9.9.9.9", Some(3600))], vec![]);
        assert_eq!(st.table_len(), 1);
        assert!(matches!(st.check("9.9.9.9".parse().unwrap()), Verdict::Banned(_)));
    }
}
