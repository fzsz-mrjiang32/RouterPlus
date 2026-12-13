//! 引擎配置：来自环境变量（启动时）+ 管理后端经 IPC 热下发（运行时）。
//! 三层架构中 engine 是数据面，配置唯一真相在管理后端；env 只是冷启动兜底。

use serde::{Deserialize, Serialize};
use std::env;

/// 引擎静态配置（进程启动时确定，环境变量提供默认值）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineConfig {
    /// 数据面监听地址（接收客户端明文 HTTP 请求）
    pub listen_addr: String,
    /// 控制面监听地址（管理后端下发规则/配置、拉统计）
    pub control_addr: String,
    /// 默认上游（当规则未指定时转发到此）
    pub default_upstream: String,
    /// tokio worker 线程数（0 = 按 CPU 核数）
    pub worker_threads: usize,
    /// 构建期版本信息（展示版本 + 整型判据）
    pub version: String,
    pub version_code: i64,
    /// v2.0.0-a3：引擎档位（lite / balanced / full），由 ENGINE_TIER 环境变量指定。
    /// 档位决定能力开关；未实现的能力在代理层安全降级为透传。
    pub tier: String,
}

/// 档位能力开关（与 server 侧 engine-tiers.ts 口径一致）。
///
/// 规则动作（pass / deny / drop / mock / redirect）**不按档位分层**：
/// 所有档位都完整支持，因为它们是数据面正确性的基础，不是"进阶能力"。
/// v2.0.0-a6 起 redirect（301/302/307/308）补齐，此前被静默降级为 pass。
/// 下面的能力位只控制"进阶能力"是否在数据面真正执行：
/// - site_routing：已实现（proxy.rs 按 host+path 选上游）；
/// - waf：已实现（waf.rs：IP 封禁 / 白名单 / CIDR 访问控制）；
/// - rewrite：**部分实现**——请求头改写（rewrite.rs：FULL/JSON_PATH/REGEX + remove）
///   与确定性改写步骤（rewrite.rs + template.rs：setHeader / removeHeader / jsonPath /
///   regex / setVar / delay，模板变量支持 clientIp/method/path/host/query/req.header/local/user/now/uuid）。
///   rewriteSteps 中的 `op=script` 步、rewriteReqBody / rewriteResHeaders / Worker 脚本尚未迁移，
///   由 server 侧 `computeDataPlaneBlockers()` 守卫：命中这些配置时整体回退 Nest 稳定内核，
///   不会静默失效（这是 v2.0.0-a7 之前的真实事故：规则标称支持、实际不执行）；
/// - worker / traffic_log：控制面标称开关，数据面执行逻辑逐档迁移中。
#[derive(Debug, Clone, Copy)]
pub struct TierCapabilities {
    pub site_routing: bool,
    pub waf: bool,
    pub rewrite: bool,
    pub worker: bool,
    pub traffic_log: bool,
}

impl EngineConfig {
    /// 当前档位的能力集合。Lite 只有基本转发 + 规则动作 + 统计。
    pub fn capabilities(&self) -> TierCapabilities {
        match self.tier.as_str() {
            "balanced" => TierCapabilities {
                site_routing: true,
                waf: true,
                rewrite: true,
                worker: false,
                traffic_log: true,
            },
            "full" => TierCapabilities {
                site_routing: true,
                waf: true,
                rewrite: true,
                worker: true,
                traffic_log: true,
            },
            _ => TierCapabilities {
                site_routing: false,
                waf: false,
                rewrite: false,
                worker: false,
                traffic_log: false,
            },
        }
    }
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            listen_addr: env::var("ENGINE_LISTEN").unwrap_or_else(|_| "0.0.0.0:18080".into()),
            control_addr: env::var("ENGINE_CONTROL").unwrap_or_else(|_| "127.0.0.1:19090".into()),
            default_upstream: env::var("ENGINE_UPSTREAM")
                .unwrap_or_else(|_| "http://127.0.0.1:8081".into()),
            worker_threads: env::var("ENGINE_WORKERS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(0),
            version: env!("CARGO_PKG_VERSION").to_string(),
            // 与仓库根 version.json 的 versionCode 对齐（阶段4发布时校验一致性）
            version_code: env::var("ENGINE_VERSION_CODE")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(106),
            tier: env::var("ENGINE_TIER")
                .unwrap_or_else(|_| "lite".into())
                .trim()
                .to_lowercase(),
        }
    }
}

impl EngineConfig {
    pub fn from_env() -> Self {
        Self::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_has_valid_addrs() {
        let cfg = EngineConfig::default();
        assert!(cfg.listen_addr.contains(':'));
        assert!(cfg.control_addr.contains(':'));
        assert!(cfg.default_upstream.starts_with("http"));
        assert_eq!(cfg.version_code, 106);
    }

    #[test]
    fn tier_capabilities_progress() {
        let mut cfg = EngineConfig::default();
        cfg.tier = "lite".into();
        let lite = cfg.capabilities();
        assert!(!lite.waf && !lite.rewrite && !lite.worker);
        cfg.tier = "balanced".into();
        let balanced = cfg.capabilities();
        assert!(balanced.waf && balanced.rewrite && !balanced.worker);
        cfg.tier = "full".into();
        assert!(cfg.capabilities().worker);
    }
}
