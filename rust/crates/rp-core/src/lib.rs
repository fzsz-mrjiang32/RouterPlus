//! 共享基础库：配置、IP/CIDR 运算、封禁表、进程间 RPC、内核态封禁。
//!
//! 五个进程（bootstrap / sqlite / engine / panel / static）都依赖这一层，
//! 保证「什么算一个 IP 段」「封禁怎么匹配」「RPC 怎么编解码」只有一份实现。

pub mod acme;
pub mod ban;
pub mod config;
pub mod crypto;
pub mod ipnet;
pub mod kernel;
pub mod rpc;
pub mod time;

pub use config::Config;
pub mod tls;
