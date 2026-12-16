//! `cargo xtask waivers check`（契约 C11.1–C11.3）
//!
//! 豁免可以存在，但必须写清条款、到期时间；到期未关闭就是红主干。

use crate::capabilities::Report;
use crate::scan;
use crate::Repo;

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        errors: Vec::new(),
        rows: Vec::new(),
    };
    let dir = repo.root.join("docs/waivers");
    let mut files = scan::files(&repo.root, "docs/waivers", "md");
    files.retain(|f| f.file_name().and_then(|n| n.to_str()) != Some("README.md"));
    if !dir.is_dir() {
        rep.errors
            .push("docs/waivers/ 不存在：豁免没有地方登记（C11.1）".into());
        return rep;
    }

    let today = days_since_epoch();
    for file in files {
        let name = file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        let src = scan::read(&file);
        let (Some(violates), Some(expires)) = (field(&src, "violates:"), field(&src, "expires:"))
        else {
            rep.errors.push(format!(
                "{name} 缺少 `violates:` 或 `expires:` 头（C11.1 要求写清条款与到期版本）"
            ));
            continue;
        };
        let Some(deadline) = parse_date(&expires) else {
            rep.errors
                .push(format!("{name} 的 expires `{expires}` 不是 YYYY-MM-DD"));
            continue;
        };
        if deadline < today {
            rep.errors.push(format!(
                "{name} 已于 {expires} 到期但没关闭：要么补完，要么重新评审（C11.2）"
            ));
        }
        if violates.contains("M1") || violates.contains("C7") {
            rep.errors.push(format!(
                "{name} 豁免了 {violates}：M1（真实优先）与 C7（安全）不接受豁免（C11.3）"
            ));
        }
        rep.rows
            .push(format!("  {name:<44} {violates:<14} 到期 {expires}"));
    }

    if rep.rows.is_empty() {
        rep.rows.push("  （没有未关闭的豁免）".into());
    }
    rep
}

/// 只在文件头部（frontmatter）里找字段，避免正文里出现同名文字就算数。
fn field(src: &str, key: &str) -> Option<String> {
    src.lines()
        .take(12)
        .find_map(|line| line.trim().strip_prefix(key).map(|v| v.trim().to_string()))
        .filter(|v| !v.is_empty())
}

fn parse_date(text: &str) -> Option<i64> {
    let mut parts = text.split('-');
    let y: i32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let d: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d))
}

fn days_since_epoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(0)
}

/// Howard Hinnant 的 civil-from-days 逆运算。
fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_epoch_and_a_future_date() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert!(days_from_civil(2027, 3, 31) > days_from_civil(2026, 12, 16));
    }
}
