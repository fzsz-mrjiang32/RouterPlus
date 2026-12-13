//! rpplus-engine：RouterPlus++ 核心 engine（三层架构的数据面）。
//!
//! - `config`：启动配置（env + 管理后端热下发）
//! - `proxy`：代理转发热路径
//! - `stats`：线程安全统计（细粒度多维）
//! - `module`：Module trait（内置核心能力 + 独立 boeyu 模块）
//! - `ipc`：控制面（管理后端 ↔ engine）
//! - `sites`：站点路由（按 Host + 路径前缀选上游，Balanced/Full 档位能力）

pub mod config;
pub mod ipc;
pub mod module;
pub mod proxy;
pub mod rewrite;
pub mod rules;
pub mod sites;
pub mod stats;
pub mod template;
pub mod waf;
