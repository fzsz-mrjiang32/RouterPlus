//! 源码扫描：从真实代码里抽出「界面/接口清单」，供 capabilities / model 检查共用。
//!
//! 原则（C1.6）：扫描的是路由表、路由配置、e2e 测试函数与生成物本身，
//! 不接受任何手工维护的镜像清单——否则清单会变成第二份事实来源（M2）。

use std::fs;
use std::path::{Path, PathBuf};

pub fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_else(|e| panic!("读取 {} 失败：{e}", path.display()))
}

/// 递归收集指定后缀的文件，跳过构建产物与依赖目录。
pub fn walk(dir: &Path, ext: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if matches!(name.as_str(), "target" | "node_modules" | ".git" | "dist") {
                continue;
            }
            walk(&path, ext, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some(ext) {
            out.push(path);
        }
    }
}

pub fn files(root: &Path, rel: &str, ext: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk(&root.join(rel), ext, &mut out);
    out.sort();
    out
}

/// 从路由表（`admin/mod.rs`）里抽出所有 `"/api/..."` 路径。
///
/// 只认 `.route("` 之后的字面量：这样做不到 100% 的语法分析，但足以让
/// 「新增路由却没登记能力」变成一次失败，而不是一次人工疏忽。
pub fn routes(mod_rs: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = mod_rs;
    while let Some(pos) = rest.find(".route(") {
        let tail = &rest[pos + ".route(".len()..];
        // 路径可能紧跟括号，也可能换行后再写（多行 `.route(\n "..."`）
        if let Some(start) = tail.find('"') {
            let after = &tail[start + 1..];
            if let Some(end) = after.find('"') {
                let path = &after[..end];
                if path.starts_with('/') && !out.iter().any(|p| p == path) {
                    out.push(path.to_string());
                }
            }
        }
        rest = &rest[pos + ".route(".len()..];
    }
    out.sort();
    out
}

/// 路由表里真正 import 的视图名（`views/XxxView.vue` → `XxxView`）。
///
/// 孤儿界面要看「有没有路由把组件挂上来」，不能拿文件名去猜路由 `name`：
/// 同一批视图在站点作用域下叫 `site-rules` / `site-settings`，按名字比对会把
/// 正常的嵌套路由全判成孤儿。
pub fn view_imports(router_ts: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = router_ts;
    while let Some(pos) = rest.find("views/") {
        let tail = &rest[pos + "views/".len()..];
        let end = tail
            .find(|c: char| !(c.is_alphanumeric() || c == '_'))
            .unwrap_or(tail.len());
        let name = &tail[..end];
        if !name.is_empty() && !out.iter().any(|n| n == name) {
            out.push(name.to_string());
        }
        rest = &tail[end..];
    }
    out
}

/// 前端路由名（`console.<name>` 的唯一来源）。
pub fn pages(router_ts: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in router_ts.lines() {
        let Some(pos) = line.find("name: '") else {
            continue;
        };
        let tail = &line[pos + "name: '".len()..];
        if let Some(end) = tail.find('\'') {
            let name = &tail[..end];
            if !out.iter().any(|p| p == name) {
                out.push(name.to_string());
            }
        }
    }
    out.sort();
    out
}

/// 前端视图文件（`XxxView.vue`），用来发现「有文件但没登记页面」的孤儿界面。
pub fn views(frontend_src: &Path) -> Vec<String> {
    let dir = frontend_src.join("views");
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(".vue").map(str::to_string)
        })
        .collect();
    out.sort();
    out
}

/// e2e 断言名：`backend/tests/` 下所有 `fn <name>(`。
pub fn test_fns(tests_dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    for file in files(tests_dir, "", "rs") {
        let src = read(&file);
        for line in src.lines() {
            let trimmed = line.trim_start();
            let Some(rest) = trimmed.strip_prefix("async fn ") else {
                continue;
            };
            if let Some(end) = rest.find('(') {
                out.push((rest[..end].to_string(), file.clone()));
            }
        }
    }
    out
}

/// 逐个取出 `pub async fn <name>` 的函数体（用于「返回成功但没做事」的粗筛）。
pub fn handlers(src: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = src;
    while let Some(pos) = rest.find("pub async fn ") {
        let tail = &rest[pos + "pub async fn ".len()..];
        let name_end = tail.find('(').unwrap_or(0);
        let name = tail[..name_end].trim().to_string();
        let body_start = pos + "pub async fn ".len();
        let next = rest[body_start..]
            .find("pub async fn ")
            .map(|n| body_start + n)
            .unwrap_or(rest.len());
        out.push((name, rest[body_start..next].to_string()));
        rest = &rest[next..];
        if rest.is_empty() {
            break;
        }
    }
    out
}
