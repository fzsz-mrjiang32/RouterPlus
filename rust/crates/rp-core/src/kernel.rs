//! 内核态封禁：把封禁段写进 nftables interval 集合，命中包在 prerouting 就被丢弃，
//! 不进入用户态、不占 engine 的连接槽——这是 DDoS 场景下把 p95 从 40s 拉回毫秒级的关键。
//!
//! 设计约束：
//! - **用户态永远是权威**：nft 不存在/无权限/内核不支持时，engine 仍按内存表丢弃连接，
//!   内核态只是「更早一层」，失败必须静默降级而不是让封禁失效；
//! - 集合用 `flags interval, auto-merge`，支持 CIDR 与区间；
//! - 过期由 sqlite 服务的清扫任务驱动删除，内核集合不依赖 nft 元素 timeout
//!   （老内核 interval+timeout 组合行为不一致）。

use crate::ipnet::Cidr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;

#[derive(Clone, Debug)]
pub struct KernelBan {
    pub enabled: bool,
    pub table: String,
    pub hook: String,
    pub priority: i32,
    /// 探测到的 nft 是否可用
    pub available: bool,
    /// 初始化失败闩锁：一旦 setup 失败（无 CAP_NET_ADMIN、内核不支持集合等）就永久降级，
    /// 避免每 60 秒对账都刷一遍失败日志
    failed: Arc<AtomicBool>,
}

impl KernelBan {
    pub fn detect(enabled: bool, table: &str, hook: &str, priority: i32) -> Self {
        let available = find_in_path("nft");
        if enabled && !available {
            tracing::warn!("未找到 nft 命令，内核态封禁降级为仅用户态丢弃");
        }
        KernelBan {
            enabled: enabled && available,
            table: table.to_string(),
            hook: hook.to_string(),
            priority,
            available,
            failed: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn active(&self) -> bool {
        self.enabled && self.available && !self.failed.load(Ordering::Relaxed)
    }

    pub fn disable(&self) {
        self.failed.store(true, Ordering::Relaxed);
    }

    fn set_name(&self, v6: bool) -> &'static str {
        if v6 {
            "v6"
        } else {
            "v4"
        }
    }

    /// 幂等初始化：表、集合、链、丢弃规则。失败会置降级闩锁并返回 Err。
    pub async fn setup(&self) -> Result<(), String> {
        if !self.active() {
            return Ok(());
        }
        let res = self.setup_inner().await;
        if res.is_err() {
            self.disable();
        }
        res
    }

    async fn setup_inner(&self) -> Result<(), String> {
        let table_exists = self.nft_ok(&["list", "table", "inet", &self.table]).await;
        if !table_exists {
            self.nft(&["add", "table", "inet", &self.table]).await?;
        }
        for v6 in [false, true] {
            let set = self.set_name(v6);
            let exists = self.nft_ok(&["list", "set", "inet", &self.table, set]).await;
            if !exists {
                let addr_type = if v6 { "ipv6_addr" } else { "ipv4_addr" };
                let args = vec![
                    "add".to_string(),
                    "set".into(),
                    "inet".into(),
                    self.table.clone(),
                    set.into(),
                    "{".into(),
                    "type".into(),
                    addr_type.into(),
                    ";".into(),
                    "flags".into(),
                    "interval".into(),
                    ",".into(),
                    "auto-merge".into(),
                    ";".into(),
                    "}".into(),
                ];
                self.nft_owned(&args).await?;
            }
        }
        let chain_exists = self.nft_ok(&["list", "chain", "inet", &self.table, "input"]).await;
        if !chain_exists {
            let args = vec![
                "add".to_string(),
                "chain".into(),
                "inet".into(),
                self.table.clone(),
                "input".into(),
                "{".into(),
                "type".into(),
                "filter".into(),
                "hook".into(),
                self.hook.clone(),
                "priority".into(),
                self.priority.to_string(),
                ";".into(),
                "policy".into(),
                "accept".into(),
                ";".into(),
                "}".into(),
            ];
            self.nft_owned(&args).await?;
        }
        let rules = self.nft(&["list", "chain", "inet", &self.table, "input"]).await.unwrap_or_default();
        if !rules.contains("@v4") {
            self.nft(&["add", "rule", "inet", &self.table, "input", "ip", "saddr", "@v4", "drop"])
                .await?;
        }
        if !rules.contains("@v6") {
            self.nft(&["add", "rule", "inet", &self.table, "input", "ip6", "saddr", "@v6", "drop"])
                .await?;
        }
        Ok(())
    }

    /// 批量加入（启动时回填现有封禁）
    pub async fn add_many(&self, cidrs: &[Cidr]) -> Result<(), String> {
        if !self.active() || cidrs.is_empty() {
            return Ok(());
        }
        for v6 in [false, true] {
            let elems: Vec<String> = cidrs
                .iter()
                .filter(|c| c.v6 == v6)
                .flat_map(|c| c.to_cidrs())
                .map(|c| c.to_text())
                .collect();
            if elems.is_empty() {
                continue;
            }
            let mut args: Vec<String> = vec![
                "add".into(),
                "element".into(),
                "inet".into(),
                self.table.clone(),
                self.set_name(v6).into(),
                "{".into(),
            ];
            args.extend(elems);
            args.push("}".into());
            self.nft_owned(&args).await?;
        }
        Ok(())
    }

    pub async fn add(&self, cidr: &Cidr) -> Result<(), String> {
        self.add_many(std::slice::from_ref(cidr)).await
    }

    /// 删除。元素不存在时 nft 会报错，这里吞掉（清理路径必须幂等）
    pub async fn remove_many(&self, cidrs: &[Cidr]) -> Result<(), String> {
        if !self.active() || cidrs.is_empty() {
            return Ok(());
        }
        for v6 in [false, true] {
            let elems: Vec<String> = cidrs
                .iter()
                .filter(|c| c.v6 == v6)
                .flat_map(|c| c.to_cidrs())
                .map(|c| c.to_text())
                .collect();
            if elems.is_empty() {
                continue;
            }
            let mut args: Vec<String> = vec![
                "delete".into(),
                "element".into(),
                "inet".into(),
                self.table.clone(),
                self.set_name(v6).into(),
                "{".into(),
            ];
            args.extend(elems);
            args.push("}".into());
            if let Err(e) = self.nft_owned(&args).await {
                tracing::debug!("内核态删除元素跳过：{e}");
            }
        }
        Ok(())
    }

    pub async fn remove(&self, cidr: &Cidr) -> Result<(), String> {
        self.remove_many(std::slice::from_ref(cidr)).await
    }

    /// 清空集合（重启回填前使用）
    pub async fn flush(&self) -> Result<(), String> {
        if !self.active() {
            return Ok(());
        }
        for v6 in [false, true] {
            let _ = self.nft(&["flush", "set", "inet", &self.table, self.set_name(v6)]).await;
        }
        Ok(())
    }

    /// 当前集合里的元素（诊断用）
    pub async fn list(&self) -> Vec<String> {
        if !self.active() {
            return vec![];
        }
        let mut out = Vec::new();
        for v6 in [false, true] {
            if let Ok(text) = self
                .nft(&["list", "set", "inet", &self.table, self.set_name(v6)])
                .await
            {
                for line in text.lines() {
                    let t = line.trim();
                    if t.starts_with("elements = {") {
                        let inner = t
                            .trim_start_matches("elements = {")
                            .trim_end_matches('}')
                            .trim_end_matches(';')
                            .trim();
                        for part in inner.split(',') {
                            let p = part.trim();
                            if !p.is_empty() {
                                out.push(p.to_string());
                            }
                        }
                    }
                }
            }
        }
        out
    }

    async fn nft(&self, args: &[&str]) -> Result<String, String> {
        let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        self.nft_owned(&owned).await
    }

    async fn nft_owned(&self, args: &[String]) -> Result<String, String> {
        if !self.active() {
            return Ok(String::new());
        }
        let fut = Command::new("nft").args(args).output();
        let out = tokio::time::timeout(Duration::from_secs(2), fut)
            .await
            .map_err(|_| "nft 执行超时".to_string())?
            .map_err(|e| format!("nft 启动失败：{e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("nft {} 失败：{}", args.join(" "), stderr.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    async fn nft_ok(&self, args: &[&str]) -> bool {
        self.nft(args).await.is_ok()
    }
}

fn find_in_path(bin: &str) -> bool {
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':') {
            let p = std::path::Path::new(dir).join(bin);
            if p.is_file() {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipnet::parse_target;

    #[test]
    fn disabled_kernel_is_noop() {
        let k = KernelBan::detect(false, "rp_ban", "prerouting", -150);
        assert!(!k.active());
        assert_eq!(k.set_name(false), "v4");
        assert_eq!(k.set_name(true), "v6");
    }

    #[tokio::test]
    async fn add_remove_noop_without_kernel() {
        // 无 nft 环境下必须静默成功（用户态兜底），不能报错阻断封禁落库
        let k = KernelBan::detect(false, "rp_ban", "prerouting", -150);
        let c = parse_target("1.2.3.0/24").unwrap();
        assert!(k.setup().await.is_ok());
        assert!(k.add(&c).await.is_ok());
        assert!(k.remove(&c).await.is_ok());
        assert!(k.list().await.is_empty());
    }
}
