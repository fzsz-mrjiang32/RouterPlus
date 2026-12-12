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
                .unwrap_or(101),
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
        assert_eq!(cfg.version_code, 101);
    }
}
