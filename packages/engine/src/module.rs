//! 模块系统（阶段1骨架 → 阶段3完成）。
//!
//! 关键约定（用户更正 v2.0.0-a1）：
//! - **内置模块**（core.*：DNS/证书/WAF/反爬/IP封禁/多站点等）是 engine 核心能力，编译进二进制；
//! - **boeyu 不是内置模块**，它是独立模块，通过同一个 Module trait 接入，可独立增删；
//! - 删除 boeyu 模块后 engine 主干不留 boeyu 功能残壳。

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;

/// 模块提供的能力标识（与旧内核 provides 概念对齐）。
pub type Capability = &'static str;

/// 模块元数据（控制面可观测性用）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ModuleInfo {
    pub id: String,
    pub builtin: bool,
    pub capabilities: Vec<String>,
    pub version: String,
}

/// 所有 engine 模块实现的接口。
///
/// 阶段3会把 boeyu 的协议解析/策略/schema 迁移为实现此 trait 的独立模块；
/// 内置能力（core.*）也在模块注册表中登记，但 `builtin=true`。
pub trait Module: Send + Sync + std::fmt::Debug {
    fn info(&self) -> ModuleInfo;
    /// 模块提供的能力点（如 "identity.parse" / "strategy.editor" / "core.waf"）。
    fn capabilities(&self) -> &[Capability];
    /// 可选：处理一条请求（数据面钩子）。默认放行。
    fn on_request(&self, _ctx: &mut crate::proxy::RequestContext) {}
}

/// 模块注册表：进程级共享，控制面可查询当前装配了哪些模块/能力。
#[derive(Debug, Clone, Default)]
pub struct ModuleRegistry {
    modules: Arc<std::sync::RwLock<Vec<Arc<dyn Module>>>>,
}

impl ModuleRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, m: Arc<dyn Module>) {
        if let Ok(mut v) = self.modules.write() {
            v.push(m);
        }
    }

    /// 查询是否装配了提供某能力的模块。
    pub fn has_capability(&self, cap: Capability) -> bool {
        self.modules
            .read()
            .map(|v| v.iter().any(|m| m.capabilities().contains(&cap)))
            .unwrap_or(false)
    }

    /// 取模块列表快照，供数据面在启动时固化（之后热路径不再取锁）。
    pub fn list(&self) -> Vec<Arc<dyn Module>> {
        self.modules
            .read()
            .map(|v| v.clone())
            .unwrap_or_default()
    }

    /// 控制面快照。
    pub fn snapshot(&self) -> Vec<ModuleInfo> {
        self.modules
            .read()
            .map(|v| v.iter().map(|m| m.info()).collect())
            .unwrap_or_default()
    }

    /// 按能力分组（便于 UI 展示"哪些能力由哪个模块提供"）。
    pub fn capability_map(&self) -> HashMap<String, Vec<String>> {
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        if let Ok(v) = self.modules.read() {
            for m in v.iter() {
                for cap in m.capabilities() {
                    map.entry((*cap).to_string())
                        .or_default()
                        .push(m.info().id);
                }
            }
        }
        map
    }
}

// ---------------------------------------------------------------------------
// 内置核心能力模块（builtin=true）：DNS/证书/WAF/反爬/IP封禁/多站点。
// 这些是 engine 主干能力，编译进二进制；不是可开关插件。
// ---------------------------------------------------------------------------

/// 通用内置模块（无请求钩子，仅登记能力）。
#[derive(Debug)]
pub struct CoreModule {
    info: ModuleInfo,
    caps: Vec<Capability>,
}

impl CoreModule {
    pub fn new(id: &str, caps: Vec<Capability>) -> Self {
        Self {
            info: ModuleInfo {
                id: id.into(),
                builtin: true,
                capabilities: caps.iter().map(|c| (*c).to_string()).collect(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            caps,
        }
    }
}

impl Module for CoreModule {
    fn info(&self) -> ModuleInfo {
        self.info.clone()
    }
    fn capabilities(&self) -> &[Capability] {
        &self.caps
    }
}

/// 装配全部内置核心能力（阶段3：DNS/证书/WAF/反爬/IP封禁/多站点）。
pub fn register_core_modules(reg: &ModuleRegistry) {
    reg.register(Arc::new(CoreModule::new(
        "core.dns-cert",
        vec!["core.dns", "core.cert"],
    )));
    reg.register(Arc::new(CoreModule::new(
        "core.security",
        vec!["core.waf", "core.crawler", "core.ipban"],
    )));
    reg.register(Arc::new(CoreModule::new(
        "core.multisite",
        vec!["core.multisite"],
    )));
}

// ---------------------------------------------------------------------------
// boeyu：独立模块（builtin=false）。提供身份解析/策略编辑/会话归集能力。
// 关键：它不是内置核心能力；删除本段后主干不留任何 boeyu 功能。
// ---------------------------------------------------------------------------

/// boeyu 独立模块。是否装配由调用方（管理后端/环境）决定；不装配则能力消失。
#[derive(Debug)]
pub struct BoeyuModule {
    info: ModuleInfo,
    caps: Vec<Capability>,
}

impl BoeyuModule {
    pub fn new() -> Self {
        let caps: Vec<Capability> = vec![
            "identity.parse",
            "strategy.editor",
            "sessions.group",
            "device.interface",
        ];
        Self {
            info: ModuleInfo {
                id: "identity.boeyu".into(),
                builtin: false, // 用户更正：boeyu 不是内置模块
                capabilities: caps.iter().map(|c| (*c).to_string()).collect(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            caps,
        }
    }
}

impl Default for BoeyuModule {
    fn default() -> Self {
        Self::new()
    }
}

impl Module for BoeyuModule {
    fn info(&self) -> ModuleInfo {
        self.info.clone()
    }
    fn capabilities(&self) -> &[Capability] {
        &self.caps
    }
    // 阶段2已把协议解析逻辑放进 proxy；boeyu 的报文解析钩子将在后续版本填充。
}

/// 默认装配：内置核心能力总是注册；boeyu 由 `enable_boeyu` 决定（默认开）。
/// 删除 boeyu 模块 = 把 `enable_boeyu` 固定为 false 且移除 BoeyuModule 定义，主干无残留。
pub fn register_default_modules(reg: &ModuleRegistry, enable_boeyu: bool) {
    register_core_modules(reg);
    if enable_boeyu {
        reg.register(Arc::new(BoeyuModule::new()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct DummyModule {
        info: ModuleInfo,
        caps: Vec<Capability>,
    }
    impl Module for DummyModule {
        fn info(&self) -> ModuleInfo {
            self.info.clone()
        }
        fn capabilities(&self) -> &[Capability] {
            &self.caps
        }
    }

    #[test]
    fn registry_tracks_capabilities() {
        let reg = ModuleRegistry::new();
        reg.register(Arc::new(DummyModule {
            info: ModuleInfo {
                id: "core.waf".into(),
                builtin: true,
                capabilities: vec!["core.waf".into()],
                version: "1".into(),
            },
            caps: vec!["core.waf"],
        }));
        assert!(reg.has_capability("core.waf"));
        assert!(!reg.has_capability("identity.parse"));
        assert_eq!(reg.snapshot().len(), 1);
    }

    #[test]
    fn core_modules_are_builtin() {
        let reg = ModuleRegistry::new();
        register_core_modules(&reg);
        let snap = reg.snapshot();
        assert_eq!(snap.len(), 3);
        assert!(snap.iter().all(|m| m.builtin));
        assert!(reg.has_capability("core.waf"));
        assert!(reg.has_capability("core.dns"));
        assert!(reg.has_capability("core.multisite"));
    }

    #[test]
    fn boeyu_is_independent_not_builtin() {
        let reg = ModuleRegistry::new();
        register_default_modules(&reg, true);
        let boeyu = reg.snapshot().into_iter().find(|m| m.id == "identity.boeyu").unwrap();
        assert_eq!(boeyu.builtin, false, "boeyu 不是内置模块");
        assert!(reg.has_capability("strategy.editor"));

        // 删除 boeyu（enable=false）：能力消失，核心能力仍在
        let reg2 = ModuleRegistry::new();
        register_default_modules(&reg2, false);
        assert!(!reg2.has_capability("strategy.editor"));
        assert!(reg2.has_capability("core.waf"));
        assert!(!reg2.snapshot().iter().any(|m| m.id == "identity.boeyu"));
    }
}
