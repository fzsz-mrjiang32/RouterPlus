//! `cargo xtask capabilities check`（契约 C1.1–C1.6、C8.2）
//!
//! 三方比对：`capabilities.yaml` ↔ 真实路由表/前端路由 ↔ e2e 断言。
//! 任一侧多出一个、少掉一个、或状态说了假话，都失败。

use std::collections::BTreeSet;

use serde::Deserialize;

use crate::scan;
use crate::Repo;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    pub version: u32,
    #[serde(default)]
    pub allow_ok_true: Vec<AllowedOkTrue>,
    pub capabilities: Vec<Capability>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AllowedOkTrue {
    /// `相对路径:函数名`
    pub plane: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Implemented,
    Degraded,
    Planned,
    Retired,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capability {
    pub id: String,
    pub title: String,
    pub status: Status,
    #[serde(default)]
    pub surface: Vec<String>,
    #[serde(default)]
    pub plane: Option<String>,
    #[serde(default)]
    pub e2e: Option<String>,
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    /// 替代能力 id；`replacement: null` 表示没有替代，但字段必须出现（§10）。
    /// 注意 serde 会把显式 null 读成 None，所以「字段是否出现」另用原始 YAML 判断。
    #[serde(default)]
    pub replacement: Option<serde_yaml::Value>,
    #[serde(default)]
    pub issue: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

impl Capability {
    fn routes(&self) -> impl Iterator<Item = &str> {
        self.surface.iter().filter_map(|s| s.strip_prefix("rest:"))
    }
    fn pages(&self) -> impl Iterator<Item = &str> {
        self.surface
            .iter()
            .filter_map(|s| s.strip_prefix("console:"))
    }
}

pub struct Report {
    pub errors: Vec<String>,
    pub rows: Vec<String>,
}

impl Report {
    fn err(&mut self, msg: impl Into<String>) {
        self.errors.push(msg.into());
    }
}

/// 哪些能力的 `replacement` 键真的出现在文件里（`null` 也算）。
fn replacement_declared(repo: &Repo) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let Ok(text) = std::fs::read_to_string(repo.root.join("capabilities.yaml")) else {
        return out;
    };
    let Ok(serde_yaml::Value::Mapping(root)) = serde_yaml::from_str::<serde_yaml::Value>(&text)
    else {
        return out;
    };
    let Some(serde_yaml::Value::Sequence(caps)) = root.get("capabilities") else {
        return out;
    };
    for cap in caps {
        let serde_yaml::Value::Mapping(map) = cap else {
            continue;
        };
        let id = map.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        if !id.is_empty() && map.contains_key("replacement") {
            out.insert(id.to_string());
        }
    }
    out
}

pub fn load(repo: &Repo) -> Result<Registry, String> {
    let path = repo.root.join("capabilities.yaml");
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("读不到 {}：{e}（C1.1 要求它存在）", path.display()))?;
    serde_yaml::from_str(&text).map_err(|e| format!("capabilities.yaml 解析失败：{e}"))
}

/// 从 plane 字段拆出 (文件, 符号)。
fn split_plane(plane: &str) -> Option<(&str, &str)> {
    plane.rsplit_once(':')
}

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        errors: Vec::new(),
        rows: Vec::new(),
    };
    let reg = match load(repo) {
        Ok(r) => r,
        Err(e) => {
            rep.err(e);
            return rep;
        }
    };
    if reg.version != 1 {
        rep.err(format!(
            "capabilities.yaml version={} 不受支持（当前只认 1）",
            reg.version
        ));
    }

    let mod_rs =
        std::fs::read_to_string(repo.root.join("backend/src/admin/mod.rs")).unwrap_or_default();
    let real_routes = scan::routes(&mod_rs);
    if real_routes.is_empty() {
        rep.err("没有从 backend/src/admin/mod.rs 扫到任何路由：扫描器失效，检查不算通过（C12.2）");
    }
    let router_ts =
        std::fs::read_to_string(repo.root.join("frontend/src/router/index.ts")).unwrap_or_default();
    let real_pages = scan::pages(&router_ts);
    if real_pages.is_empty() {
        rep.err("没有从 frontend/src/router/index.ts 扫到任何页面：扫描器失效（C12.2）");
    }
    let tests = scan::test_fns(&repo.root.join("backend/tests"));
    if tests.len() < 15 {
        rep.err(format!(
            "e2e 断言只有 {} 条，契约 C8.5 要求至少 15 条",
            tests.len()
        ));
    }
    let test_names: BTreeSet<&str> = tests.iter().map(|(n, _)| n.as_str()).collect();

    let mut ids = BTreeSet::new();
    let mut covered_routes = BTreeSet::new();
    let mut covered_pages = BTreeSet::new();

    for cap in &reg.capabilities {
        if !ids.insert(cap.id.clone()) {
            rep.err(format!("[{}] id 重复（C1.1 一个能力一个 id）", cap.id));
        }
        if cap.surface.is_empty() {
            rep.err(format!(
                "[{}] surface 为空：能力必须能指出出现在哪些界面/接口",
                cap.id
            ));
        }
        for s in &cap.surface {
            if !(s.starts_with("console:")
                || s.starts_with("rest:")
                || s.starts_with("data-plane:"))
            {
                rep.err(format!(
                    "[{}] surface `{s}` 前缀非法，只能是 console: / rest: / data-plane:",
                    cap.id
                ));
            }
        }

        let plane_ok = cap.plane.as_deref().and_then(|p| {
            let (file, symbol) = split_plane(p)?;
            let path = repo.root.join(file);
            let src = std::fs::read_to_string(&path).ok()?;
            if symbol.is_empty() || src.contains(symbol) {
                Some(())
            } else {
                None
            }
        });

        match cap.status {
            Status::Implemented => {
                for (field, present) in [
                    ("plane", cap.plane.is_some()),
                    ("e2e", cap.e2e.is_some()),
                    ("since", cap.since.is_some()),
                ] {
                    if !present {
                        rep.err(format!(
                            "[{}] status=implemented 缺少 `{field}`（C1.2：代码路径 + 断言，缺一不可）",
                            cap.id
                        ));
                    }
                }
                if cap.plane.is_some() && plane_ok.is_none() {
                    rep.err(format!(
                        "[{}] plane `{}` 指不到代码：文件不存在或符号不在文件里（C1.2）",
                        cap.id,
                        cap.plane.as_deref().unwrap_or("")
                    ));
                }
                if let Some(e2e) = &cap.e2e {
                    if !test_names.contains(e2e.as_str()) {
                        rep.err(format!(
                            "[{}] e2e `{e2e}` 在 backend/tests 里找不到（C8.2）",
                            cap.id
                        ));
                    }
                }
                for r in cap.routes() {
                    if !real_routes.iter().any(|x| x == r) {
                        rep.err(format!(
                            "[{}] 声明了 rest:{r}，但路由表里没有这条路由（登记与代码不一致）",
                            cap.id
                        ));
                    }
                    covered_routes.insert(r.to_string());
                }
                for p in cap.pages() {
                    if !real_pages.iter().any(|x| x == p) {
                        rep.err(format!(
                            "[{}] 声明了 console:{p}，但前端路由里没有这个页面",
                            cap.id
                        ));
                    }
                    covered_pages.insert(p.to_string());
                }
            }
            Status::Degraded => {
                if cap.reason.is_none() {
                    rep.err(format!(
                        "[{}] degraded 必须写 reason：缺什么（C1.3）",
                        cap.id
                    ));
                }
                if cap.pages().count() == 0 {
                    rep.err(format!(
                        "[{}] degraded 必须挂在一个 console 页面上，并在界面上明示（C1.3）",
                        cap.id
                    ));
                }
                for p in cap.pages() {
                    let view = format!("frontend/src/views/{}View.vue", pascal(p));
                    match std::fs::read_to_string(repo.root.join(&view)) {
                        Ok(src) if src.contains(&cap.id) => {
                            covered_pages.insert(p.to_string());
                        }
                        Ok(_) => rep.err(format!(
                            "[{}] 界面降级提示缺失：{view} 里找不到 `{}`（C1.3 要求在界面上明示，而不是只写文档）",
                            cap.id, cap.id
                        )),
                        Err(_) => rep.err(format!("[{}] 找不到页面文件 {view}", cap.id)),
                    }
                }
                for r in cap.routes() {
                    covered_routes.insert(r.to_string());
                }
            }
            Status::Planned => {
                if cap.issue.is_none() {
                    rep.err(format!(
                        "[{}] planned 必须写 issue：占位控件点击后要给出「未实现，见 #issue」（C1.4）",
                        cap.id
                    ));
                }
                for r in cap.routes() {
                    if real_routes.iter().any(|x| x == r) {
                        rep.err(format!(
                            "[{}] 声明 planned 但路由 {r} 已上线：要么改成 implemented 并补断言，要么下线（C1.4/C1.5）",
                            cap.id
                        ));
                    }
                }
                for p in cap.pages() {
                    if real_pages.iter().any(|x| x == p) {
                        rep.err(format!(
                            "[{}] 声明 planned 但页面 {p} 已可访问（C1.4）",
                            cap.id
                        ));
                    }
                }
            }
            Status::Retired => {
                let declared = replacement_declared(repo);
                let has_replacement = declared.contains(&cap.id) || cap.replacement.is_some();
                if cap.reason.is_none() || !has_replacement {
                    rep.err(format!(
                        "[{}] retired 必须写 reason + replacement（没有替代就写 `replacement: null`，C1.1/§10）",
                        cap.id
                    ));
                }
                for r in cap.routes() {
                    if real_routes.iter().any(|x| x == r) {
                        rep.err(format!(
                            "[{}] 声明 retired 但路由 {r} 仍挂在路由表上：下线不彻底（§10）",
                            cap.id
                        ));
                    }
                }
                for p in cap.pages() {
                    if real_pages.iter().any(|x| x == p) {
                        rep.err(format!(
                            "[{}] 声明 retired 但页面 {p} 仍可访问：下线不彻底（§10）",
                            cap.id
                        ));
                    }
                }
            }
        }

        rep.rows.push(format!(
            "  {:<30} {:<11} {}{}",
            cap.id,
            format!("{:?}", cap.status).to_lowercase(),
            cap.title,
            cap.note
                .as_ref()
                .map(|n| format!("（{n}）"))
                .unwrap_or_default()
        ));
    }

    // 反向：界面有、登记无
    for r in &real_routes {
        if !covered_routes.contains(r) {
            rep.err(format!(
                "路由 {r} 没有登记在任何能力里（C1.1 界面有、登记无）"
            ));
        }
    }
    for p in &real_pages {
        if !covered_pages.contains(p) {
            rep.err(format!("页面 {p} 没有登记在任何能力里（C1.1）"));
        }
    }
    // 孤儿视图：有 .vue 但路由表里没有
    for view in scan::views(&repo.root.join("frontend/src")) {
        let Some(name) = view.strip_suffix("View") else {
            rep.err(format!("视图 {view}.vue 命名不符合 <Name>View.vue"));
            continue;
        };
        let kebab = kebab(name);
        if !real_pages.iter().any(|p| p == &kebab) {
            rep.err(format!(
                "视图 {view}.vue 没有对应的前端路由（孤儿界面：用户进不去，但代码还在）"
            ));
        }
    }

    // 假成功粗筛：`"ok": true` 必须逐条登记理由（C1.5 / M1）
    let allowed: BTreeSet<&str> = reg.allow_ok_true.iter().map(|a| a.plane.as_str()).collect();
    for file in scan::files(&repo.root, "backend/src", "rs") {
        let rel = file
            .strip_prefix(&repo.root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        if rel.contains("models_gen") {
            continue;
        }
        let src = scan::read(&file);
        for (name, body) in scan::handlers(&src) {
            if body.contains("\"ok\": true") {
                let plane = format!("{rel}:{name}");
                if !allowed.contains(plane.as_str()) {
                    rep.err(format!(
                        "{plane} 返回 {{\"ok\": true}} 但没有登记：空实现必须改成 501（C1.5）"
                    ));
                }
            }
        }
    }
    for a in &reg.allow_ok_true {
        if split_plane(&a.plane).is_none() {
            rep.err(format!(
                "allow_ok_true 的 plane `{}` 必须是 `文件:函数`",
                a.plane
            ));
        }
        if a.reason.trim().is_empty() {
            rep.err(format!("allow_ok_true `{}` 缺少理由", a.plane));
        }
    }

    // 未实现标记不得进主干
    for file in scan::files(&repo.root, "backend/src", "rs") {
        let src = scan::read(&file);
        for marker in ["todo!(", "unimplemented!("] {
            if src.contains(marker) {
                rep.err(format!(
                    "{} 里还有 `{marker}`：未实现要走 501 + capability id，不允许把坑留在主干（C1.5）",
                    file.display()
                ));
            }
        }
    }

    rep
}

fn pascal(page: &str) -> String {
    page.split('-')
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect()
}

fn kebab(view: &str) -> String {
    let mut out = String::new();
    for (i, c) in view.chars().enumerate() {
        if c.is_uppercase() {
            if i > 0 {
                out.push('-');
            }
            out.extend(c.to_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}
