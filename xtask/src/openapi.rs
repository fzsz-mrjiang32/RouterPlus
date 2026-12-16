//! `cargo xtask openapi check|gen`（契约 C5.4）
//!
//! 后端类型 → OpenAPI → 前端 `schema.d.ts` 是一条生成链。这条检查保证链子的第一段
//! （后端真实路由 → `frontend/openapi.json`）不会漂移；第二段由 `pnpm gen:api` 负责，
//! 并在 CI 的 web 构建里以类型错误暴露。

use std::process::Command;

use crate::capabilities::Report;
use crate::Repo;

const OUT: &str = "frontend/openapi.json";

fn produce(repo: &Repo) -> Result<String, String> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let output = Command::new(cargo)
        .args([
            "run",
            "--quiet",
            "--manifest-path",
            "backend/Cargo.toml",
            "--",
            "openapi",
        ])
        .current_dir(&repo.root)
        .output()
        .map_err(|e| format!("跑不动 `cargo run -- openapi`：{e}"))?;
    if !output.status.success() {
        return Err(format!(
            "`cargo run -- openapi` 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    String::from_utf8(output.stdout).map_err(|e| format!("OpenAPI 输出不是 UTF-8：{e}"))
}

pub fn generate(repo: &Repo) -> Result<(), String> {
    let text = produce(repo)?;
    std::fs::write(repo.root.join(OUT), &text).map_err(|e| format!("写 {OUT} 失败：{e}"))?;
    println!("已生成 {OUT}；前端接着跑 `pnpm gen:api` 更新 schema.d.ts");
    Ok(())
}

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        errors: Vec::new(),
        rows: Vec::new(),
    };
    match produce(repo) {
        Ok(text) => {
            let fresh: serde_json::Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(e) => {
                    rep.errors
                        .push(format!("后端导出的 OpenAPI 不是合法 JSON：{e}"));
                    return rep;
                }
            };
            let current = std::fs::read_to_string(repo.root.join(OUT))
                .ok()
                .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
            match current {
                Some(cur) if cur == fresh => rep.rows.push(format!("  {OUT} 与后端一致")),
                Some(_) => rep.errors.push(format!(
                    "{OUT} 过期：跑 `cargo xtask openapi gen` 再 `pnpm gen:api`（C5.4 只改一边不算改完）"
                )),
                None => rep.errors.push(format!("{OUT} 不存在或不是合法 JSON")),
            }
        }
        Err(e) => rep.errors.push(e),
    }
    rep
}
