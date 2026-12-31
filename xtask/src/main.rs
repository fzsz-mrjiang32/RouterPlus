//! RouterPlus 工程门禁（契约 v1 C1.6 / C2.1 / C8.5）
//!
//! ```text
//! cargo xtask capabilities check   登记 ↔ 界面 ↔ e2e 三方一致
//! cargo xtask model gen            由 schema/rp.model.yaml 生成 Rust 类型与列清单
//! cargo xtask model check          生成物一致 + 字段唯一 + 迁移列一致
//! cargo xtask size check           前端单文件行数上限
//! cargo xtask waivers check        豁免是否到期（C11.2）
//! cargo xtask debt check           存量债只减不增（C11.4）
//! cargo xtask openapi gen|check    后端 OpenAPI 与 frontend/openapi.json 保持一致（C5.4）
//! cargo xtask discipline check     UI 文案/色值/静态状态/测试配套/前后端口径纪律门禁
//! cargo xtask check                以上各项一起跑（CI 的 2)/3) 道闸）
//! ```

mod capabilities;
mod discipline;
mod debt;
mod model;
mod openapi;
mod scan;
mod size;
mod waivers;

use std::path::PathBuf;
use std::process::ExitCode;

use capabilities::Report;

pub struct Repo {
    pub root: PathBuf,
}

fn main() -> ExitCode {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("xtask 应位于仓库根目录下的 xtask/")
        .to_path_buf();
    let repo = Repo { root };

    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match cmd.as_slice() {
        ["capabilities", "check"] => one("capabilities check", capabilities::check(&repo)),
        ["model", "gen"] => match model::generate(&repo) {
            Ok(()) => Ok(()),
            Err(e) => Err(e),
        },
        ["model", "check"] => one("model check", model::check(&repo)),
        ["size", "check"] => one("size check", size::check(&repo)),
        ["waivers", "check"] => one("waivers check", waivers::check(&repo)),
        ["debt", "check"] => one("debt check", debt::check(&repo)),
        ["openapi", "gen"] => openapi::generate(&repo),
        ["openapi", "check"] => one("openapi check", openapi::check(&repo)),
        ["discipline", "check"] => one("discipline check", discipline::check(&repo)),
        ["check"] => {
            let mut ok = true;
            for (name, rep) in [
                ("capabilities check", capabilities::check(&repo)),
                ("model check", model::check(&repo)),
                ("size check", size::check(&repo)),
                ("waivers check", waivers::check(&repo)),
                ("debt check", debt::check(&repo)),
                ("openapi check", openapi::check(&repo)),
                ("discipline check", discipline::check(&repo)),
            ] {
                if !print(name, rep) {
                    ok = false;
                }
            }
            return if ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            };
        }
        _ => {
            eprintln!(
                "用法：cargo xtask <capabilities check|model gen|model check|size check|waivers check|debt check|openapi gen|openapi check|discipline check|check>"
            );
            return ExitCode::FAILURE;
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("✗ {e}");
            ExitCode::FAILURE
        }
    }
}

fn one(name: &str, rep: Report) -> Result<(), String> {
    if print(name, rep) {
        Ok(())
    } else {
        Err(format!("{name} 未通过"))
    }
}

/// 打印一份报告，返回是否通过。
fn print(name: &str, rep: Report) -> bool {
    println!("== {name} ==");
    for row in &rep.rows {
        println!("{row}");
    }
    if rep.errors.is_empty() {
        println!("✓ 通过\n");
        true
    } else {
        for e in &rep.errors {
            println!("✗ {e}");
        }
        println!("共 {} 处违规\n", rep.errors.len());
        false
    }
}
