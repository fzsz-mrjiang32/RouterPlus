//! 数据面引擎库：封禁状态、异常检测、WAF、反向代理。
//! 拆成 lib 是为了让集成测试能直接构造状态做单测，不必起进程。

pub mod anomaly;
pub mod bans;
pub mod cache;
pub mod metrics;
pub mod proxy;
pub mod state;
pub mod waf;
