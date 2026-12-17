//! `cargo xtask debt check`（契约 C11.4：存量债只减不增）
//!
//! `debt-baseline.json` 记录契约生效时旧代码里的违规数量。检查只扫描 `rust/` 与
//! `packages/`（旧实现，只作行为参考）；`backend/` + `frontend/` 是干净的新代码，
//! 违规数量必须永远是 0——那边由 capabilities / model 检查直接卡死。

use serde::Deserialize;
use std::path::Path;

use crate::capabilities::Report;
use crate::scan;
use crate::Repo;

#[derive(Debug, Deserialize)]
struct Baseline {
    version: u32,
    baseline: Counts,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Counts {
    /// 旧面板里返回 `{"ok":true}` 的空路由数量
    legacy_compat_ok_routes: usize,
    /// 旧前端 `ElMessage` 直接调用数量（C1.3 要求统一提示组件的前置工作）
    legacy_elmessage_calls: usize,
}

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        errors: Vec::new(),
        rows: Vec::new(),
    };
    let path = repo.root.join("debt-baseline.json");
    let base: Baseline = match std::fs::read_to_string(&path)
        .map_err(|e| e.to_string())
        .and_then(|t| serde_json::from_str(&t).map_err(|e| e.to_string()))
    {
        Ok(b) => b,
        Err(e) => {
            rep.errors
                .push(format!("debt-baseline.json 读不了或格式不对：{e}"));
            return rep;
        }
    };
    if base.version != 1 {
        rep.errors.push(format!(
            "debt-baseline.json version={} 不受支持",
            base.version
        ));
    }

    let compat_ok = count_compat_ok(&repo.root.join("rust"));
    let elmessage = count_elmessage(&repo.root.join("packages"));

    for (name, current, allowed) in [
        (
            "legacy_compat_ok_routes",
            compat_ok,
            base.baseline.legacy_compat_ok_routes,
        ),
        (
            "legacy_elmessage_calls",
            elmessage,
            base.baseline.legacy_elmessage_calls,
        ),
    ] {
        rep.rows.push(format!(
            "  {name:<26} 当前 {current:>4} / 基线 {allowed:>4}"
        ));
        if current > allowed {
            rep.errors.push(format!(
                "{name} 从 {allowed} 涨到 {current}：存量债只减不增（C11.4）；如果是新代码引入的，请直接修掉而不是抬基线"
            ));
        } else if current < allowed {
            rep.rows.push(format!(
                "  → {name} 已下降，请在同一 PR 里把基线改成 {current}（C11.4）"
            ));
        }
    }
    if let Some(note) = &base.note {
        rep.rows.push(format!("  （{note}）"));
    }
    rep
}

fn count_compat_ok(dir: &Path) -> usize {
    let mut count = 0;
    for file in scan::files(dir, "", "rs") {
        let src = scan::read(&file);
        count += src
            .lines()
            .filter(|l| l.contains(".route(") && l.contains("compat_ok"))
            .count();
    }
    count
}

fn count_elmessage(dir: &Path) -> usize {
    let mut count = 0;
    for ext in ["vue", "ts"] {
        for file in scan::files(dir, "", ext) {
            let src = scan::read(&file);
            count += src.matches("ElMessage").count();
        }
    }
    count
}
