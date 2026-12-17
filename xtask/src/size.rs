//! `cargo xtask size check`（契约 §13：单文件最大行数 < 600）
//!
//! 只约束前端视图与组件：超过就只许拆分，不许再加逻辑。

use crate::capabilities::Report;
use crate::scan;
use crate::Repo;

const LIMIT: usize = 600;

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        errors: Vec::new(),
        rows: Vec::new(),
    };
    let mut files = scan::files(&repo.root, "frontend/src", "vue");
    files.sort();
    for file in files {
        let src = scan::read(&file);
        let lines = src.lines().count();
        let rel = file
            .strip_prefix(&repo.root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        rep.rows.push(format!("  {lines:>5}  {rel}"));
        if lines > LIMIT {
            rep.errors.push(format!(
                "{rel} 有 {lines} 行，超过 {LIMIT} 行上限：该文件只许拆分、不许加逻辑（§13）"
            ));
        }
    }
    rep
}
