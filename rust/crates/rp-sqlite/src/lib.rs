//! SQLite 服务库：表结构、查询与 RPC 处理都在这里，便于集成测试直接调用。

pub mod db;
pub mod backup;
pub mod crud;
pub mod json_crud;
pub mod specs;
pub mod service;
