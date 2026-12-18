//! 内核态封禁（P4）：把「单个公网 IP」的封禁同步到 nftables set。
//!
//! 编译期开关：`--features nft`。没有这个 feature、没有 root、没有 `nft` 命令时
//! **只降级**：记指标 + 打日志，用户态闸门照常拦截——绝不因为内核同步失败就放行。
//!
//! 安全不变量（C7.1）：
//! 1. 用户态是权威：内核 set 只是提前丢包，命中判定仍以 `BanTable` 为准；
//! 2. 只同步单个 IP（CIDR 交给用户态，避免内核 set 语义差异）；
//! 3. 环回 / 私网 / 链路本地 / 组播 / 未指定地址一律不去内核（防止把自己锁死）；
//! 4. 失败只降级，不清空已有用户态封禁；
//! 5. 降级可观测：`rp_nft_degraded_total` 每次同步失败 +1。

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::process::Command;
use std::sync::Mutex;

use crate::metrics::Metrics;
use crate::models::Ban;

const TABLE: &str = "rp";
const SET: &str = "banned";

#[derive(Debug, Default)]
struct State {
    degraded: bool,
    last_error: String,
    applied: HashSet<Ipv4Addr>,
}

/// 内核封禁的同步器：进程内单例，挂在 `AppState` 上。
#[derive(Debug)]
pub struct KernelBans {
    /// 编译期是否启用（`--features nft`）
    enabled: bool,
    state: Mutex<State>,
}

impl Default for KernelBans {
    fn default() -> Self {
        Self::new()
    }
}

impl KernelBans {
    pub fn new() -> Self {
        Self {
            enabled: cfg!(feature = "nft"),
            state: Mutex::new(State::default()),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// 当前是否处于降级（未编译 / 无 root / 命令失败）。
    pub fn degraded(&self) -> bool {
        self.state.lock().map(|s| s.degraded).unwrap_or(true)
    }

    pub fn last_error(&self) -> String {
        self.state
            .lock()
            .map(|s| s.last_error.clone())
            .unwrap_or_default()
    }

    /// 按当前封禁表重建内核 set。返回 `true` 表示已降级。
    pub fn sync(&self, bans: &[Ban], metrics: &Metrics) -> bool {
        if !self.enabled {
            self.mark_degraded("未编译 nft feature（--features nft 才启用）", metrics);
            return true;
        }
        let ips = kernel_targets(bans);
        match self.rebuild(&ips) {
            Ok(()) => {
                metrics.add(&metrics.nft_synced, ips.len() as u64);
                if let Ok(mut st) = self.state.lock() {
                    st.degraded = false;
                    st.last_error.clear();
                    st.applied = ips;
                }
                false
            }
            Err(e) => {
                self.mark_degraded(&e, metrics);
                true
            }
        }
    }

    fn mark_degraded(&self, reason: &str, metrics: &Metrics) {
        if let Ok(mut st) = self.state.lock() {
            st.degraded = true;
            st.last_error = reason.to_string();
        }
        metrics.inc(&metrics.nft_degraded);
        tracing::warn!("内核封禁降级，仅用户态生效：{reason}");
    }

    /// 用一次 `nft -f -` 重建 set：先建表/建 set（幂等），再 flush + 批量 add。
    fn rebuild(&self, ips: &HashSet<Ipv4Addr>) -> Result<(), String> {
        let mut script = String::new();
        script.push_str(&format!("add table inet {TABLE}\n"));
        script.push_str(&format!(
            "add set inet {TABLE} {SET} {{ type ipv4_addr; }}\n"
        ));
        script.push_str(&format!("flush set inet {TABLE} {SET}\n"));
        if !ips.is_empty() {
            let list: Vec<String> = ips.iter().map(|ip| ip.to_string()).collect();
            script.push_str(&format!(
                "add element inet {TABLE} {SET} {{ {} }}\n",
                list.join(", ")
            ));
        }
        let output = Command::new("nft")
            .arg("-f")
            .arg("-")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .and_then(|mut child| {
                use std::io::Write;
                if let Some(stdin) = child.stdin.as_mut() {
                    stdin.write_all(script.as_bytes())?;
                }
                child.wait_with_output()
            })
            .map_err(|e| format!("跑不动 nft：{e}"))?;
        if output.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        // 表/set 已存在不算错误（脚本要可重复执行）
        if err.contains("File exists") && !err.contains("flush") {
            return Ok(());
        }
        Err(format!("nft 执行失败：{err}"))
    }
}

/// 内核 set 的目标：单 IP、公网、IPv4（set 类型是 ipv4_addr）。
fn kernel_targets(bans: &[Ban]) -> HashSet<Ipv4Addr> {
    bans.iter()
        .filter_map(|b| {
            let raw = b.target.trim();
            if raw.contains('/') {
                return None; // CIDR 交给用户态，避免内核与用户态语义不一致
            }
            match raw.parse::<IpAddr>().ok()? {
                IpAddr::V4(ip) if is_public(ip) => Some(ip),
                _ => None,
            }
        })
        .collect()
}

fn is_public(ip: Ipv4Addr) -> bool {
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ban(target: &str) -> Ban {
        Ban {
            id: 1,
            target: target.into(),
            reason: String::new(),
            source: "manual".into(),
            method: "status403".into(),
            hits: 0,
            created_at: 0,
            expires_at: None,
        }
    }

    #[test]
    fn only_public_single_ipv4_goes_to_kernel() {
        let bans = vec![
            ban("93.184.216.34"),
            ban("10.0.0.1"),
            ban("127.0.0.1"),
            ban("192.168.1.0/24"),
            ban("2001:db8::1"),
        ];
        let ips = kernel_targets(&bans);
        assert_eq!(ips.len(), 1);
        assert!(ips.contains(&"93.184.216.34".parse::<Ipv4Addr>().unwrap()));
    }
}
