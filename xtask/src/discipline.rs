//! `cargo xtask discipline check`：面向「测试 pass，但用户感觉 bug 多」的纪律门禁。
//!
//! 所有检查都是**确定性纯函数**：输入是仓库里的源码字符串，输出是违规清单。
//! 报「有问题」前先证伪自己（剥离注释 / script / style / 白名单 / 已登记豁免），
//! 避免用假阳性把红主干变成没人看的噪音。
//!
//! 规则编号与处置办法见 `docs/REPO-DISCIPLINE.md`；白名单与豁免见 `docs/waivers/`。

use std::path::Path;

use crate::capabilities::Report;
use crate::{scan, waivers, Repo};

/// 承诺未来 / 空话形容词：出现在 `.vue` 用户可见文本里即违规。
const BANNED_UI_WORDS: &[&str] = &[
    "一键",
    "赋能",
    "无缝",
    "极致",
    "即将支持",
    "敬请期待",
    "下一版",
    "智能",
    "轻松",
    "强大",
];

/// 裸英文枚举/内部术语进入用户可见界面（证据层原始值与技术精度例外走白名单）。
const BARE_ENUM_WORDS: &[&str] = &[
    "block", "mock", "hit", "miss", "bypass", "WAF", "Upgrade", "ua~",
];

/// 静态假状态文案：必须有 `/health` 或会话探针绑定才允许出现。
const STATUS_PHRASES: &[&str] = &["运行中", "服务正常", "状态正常", "服务在线"];

/// 基线快照：2026-12-31 已有的 14 个视图。它们不强制补 spec；
/// **新增**的 `.vue` 视图必须有同名 spec 或已登记豁免（D-TEST-VIEW）。
const LEGACY_VIEWS: &[&str] = &[
    "ApiKeysView",
    "BansView",
    "CertsView",
    "DashboardView",
    "FilesView",
    "LoginView",
    "PagesView",
    "ProfileView",
    "RulesView",
    "SettingsView",
    "SiteDetailView",
    "SitesView",
    "TrafficView",
    "UsersView",
];

const ALLOWLIST_PATH: &str = "docs/waivers/discipline-allowlist.txt";
const CONSISTENCY_KEYS: &[(&str, &str)] = &[
    ("empty", "botScoreEmpty"),
    ("scanner", "botScoreScanner"),
    ("headless", "botScoreHeadless"),
    ("client", "botScoreClient"),
    ("crawler", "botScoreCrawler"),
    ("browser", "botScoreBrowser"),
    ("unknown", "botScoreUnknown"),
];

/// 一条豁免：`(规则编号, 路径前缀或 glob)`。
type Exemptions = Vec<(String, String)>;

pub fn check(repo: &Repo) -> Report {
    let mut rep = Report {
        rows: Vec::new(),
        errors: Vec::new(),
    };
    let src_root = repo.root.join("frontend/src");
    let vue_files = scan::files(&src_root, "", "vue");
    let (allowlist, waived) = exemptions(repo);
    rep.rows.push(format!(
        "  扫描 {} 个 .vue / 白名单 {} 条 / 豁免 {} 条",
        vue_files.len(),
        allowlist.len(),
        waived.len()
    ));

    ui_words_and_enums(&vue_files, &repo.root, &allowlist, &waived, &mut rep);
    vue_style_rules(&vue_files, &repo.root, &allowlist, &waived, &mut rep);
    static_status(&vue_files, &repo.root, &allowlist, &waived, &mut rep);
    test_companions(&repo.root, &allowlist, &waived, &mut rep);
    consistency(&repo.root, &allowlist, &waived, &mut rep);

    if rep.rows.is_empty() {
        rep.rows.push("  （没有需要扫描的文件）".into());
    }
    rep
}

fn rel(repo_root: &Path, file: &Path) -> String {
    file.strip_prefix(repo_root)
        .unwrap_or(file)
        .to_string_lossy()
        .replace('\\', "/")
}

fn exempt(
    rule: &str,
    path: &str,
    allowlist: &[(String, String)],
    waived: &[(String, String)],
) -> bool {
    let hit = |list: &[(String, String)]| {
        list.iter().any(|(r, p)| {
            if r != rule && r != "*" {
                return false;
            }
            if let Some(prefix) = p.strip_suffix('*') {
                path.starts_with(prefix)
            } else {
                path == p
            }
        })
    };
    hit(allowlist) || hit(waived)
}

fn exemptions(repo: &Repo) -> (Exemptions, Exemptions) {
    let mut allow = Vec::new();
    let allow_path = repo.root.join(ALLOWLIST_PATH);
    if let Ok(text) = std::fs::read_to_string(&allow_path) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((rule, path)) = line.split_once(':') {
                allow.push((rule.trim().to_string(), path.trim().to_string()));
            }
        }
    }
    (allow, waivers::discipline_exemptions(repo))
}

/// 提取 `.vue` 中用户可见文本，带原始行号。
///
/// 证伪步骤：剥掉 HTML 注释、`<script>` 与 `<style>` 整块；只保留模板文本节点与
/// `title` / `placeholder` / `aria-label` / `alt` 这几类确实会被用户读到的属性。
pub fn visible_text(src: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let mut in_script = false;
    let mut in_style = false;
    let mut in_comment = false;
    let mut in_tag = false;
    for (idx, line) in src.lines().enumerate() {
        let lineno = idx + 1;
        let mut rest = line;
        if in_tag {
            // 多行标签的属性行：只采集用户可见属性，不把 class="block" 当正文
            collect_attrs(rest, lineno, &mut out);
            match find_tag_close(rest) {
                Some(end) => {
                    in_tag = false;
                    rest = &rest[end + 1..];
                }
                None => continue,
            }
        }
        if in_comment {
            match rest.find("-->") {
                Some(end) => {
                    rest = &rest[end + 3..];
                    in_comment = false;
                }
                None => continue,
            }
        }
        if in_script || in_style {
            let close = if in_script { "</script" } else { "</style" };
            match rest.to_ascii_lowercase().find(close) {
                Some(end) => {
                    let after = &rest[end + close.len()..];
                    rest = after.strip_prefix('>').unwrap_or(after);
                    if in_script {
                        in_script = false;
                    } else {
                        in_style = false;
                    }
                }
                None => continue,
            }
        }
        loop {
            let lower = rest.to_ascii_lowercase();
            if let Some(pos) = lower.find("<!--") {
                let before = &rest[..pos];
                push_visible(before, lineno, &mut out);
                let after = &rest[pos + 4..];
                match after.find("-->") {
                    Some(end) => rest = &after[end + 3..],
                    None => {
                        in_comment = true;
                        break;
                    }
                }
                continue;
            }
            let script_pos = lower.find("<script");
            let style_pos = lower.find("<style");
            let next = match (script_pos, style_pos) {
                (Some(a), Some(b)) => Some((a.min(b), a <= b)),
                (Some(a), None) => Some((a, true)),
                (None, Some(b)) => Some((b, false)),
                (None, None) => None,
            };
            if let Some((pos, is_script)) = next {
                push_visible(&rest[..pos], lineno, &mut out);
                let close = if is_script { "</script" } else { "</style" };
                let after = &rest[pos..];
                match after.to_ascii_lowercase().find(close) {
                    Some(end) => {
                        let tail = &after[end + close.len()..];
                        rest = tail.strip_prefix('>').unwrap_or(tail);
                    }
                    None => {
                        if is_script {
                            in_script = true;
                        } else {
                            in_style = true;
                        }
                        break;
                    }
                }
                continue;
            }
            if push_visible(rest, lineno, &mut out) {
                in_tag = true;
            }
            break;
        }
    }
    out
}

const VISIBLE_ATTRS: &[&str] = &["title=", "placeholder=", "aria-label=", "alt="];

/// 找标签结束的 `>`：忽略引号内的 `>` 与箭头函数 `=>`，避免多行属性提前闭合。
fn find_tag_close(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut quote: Option<char> = None;
    while i < bytes.len() {
        let ch = s[i..].chars().next().unwrap();
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '>' && (i == 0 || bytes[i - 1] != b'=') => return Some(i),
            None => {}
        }
        i += ch.len_utf8();
    }
    None
}

fn collect_attrs(tag: &str, lineno: usize, out: &mut Vec<(usize, String)>) {
    let mut text = String::new();
    let lower = tag.to_ascii_lowercase();
    for attr in VISIBLE_ATTRS {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(attr) {
            let start = from + rel + attr.len();
            if let Some(quote) = tag[start..]
                .chars()
                .next()
                .filter(|c| *c == '"' || *c == '\'')
            {
                if let Some(end) = tag[start + 1..].find(quote) {
                    text.push(' ');
                    text.push_str(&tag[start + 1..start + 1 + end]);
                }
            }
            from = start;
        }
    }
    let trimmed = text.trim().to_string();
    if !trimmed.is_empty() {
        out.push((lineno, trimmed));
    }
}

/// 返回 true 表示本行最后一个 `<` 开启了尚未闭合的标签。
fn push_visible(line: &str, lineno: usize, out: &mut Vec<(usize, String)>) -> bool {
    let mut buf = String::new();
    let mut i = 0;
    let mut unfinished_tag = false;
    let bytes = line.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let tag_end = find_tag_close(&line[i..]).map(|e| i + e);
            match tag_end {
                Some(end) => {
                    collect_attrs(&line[i..end], lineno, out);
                    i = end + 1;
                }
                None => {
                    collect_attrs(&line[i..], lineno, out);
                    unfinished_tag = true;
                    break;
                }
            }
        } else {
            let ch = line[i..].chars().next().unwrap();
            buf.push(ch);
            i += ch.len_utf8();
        }
    }
    // 模板表达式（{{ ... }}）内部是代码，不是文案
    let filtered: String = buf
        .split("{{")
        .enumerate()
        .map(|(n, part)| {
            if n == 0 {
                part.to_string()
            } else {
                part.split_once("}}")
                    .map(|(_, tail)| tail.to_string())
                    .unwrap_or_default()
            }
        })
        .collect();
    let trimmed = filtered.trim();
    if !trimmed.is_empty() {
        out.push((lineno, trimmed.to_string()));
    }
    unfinished_tag
}

/// 提取 `<style>` 块内的非注释行，带原始行号。
pub fn style_lines(src: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let mut in_style = false;
    let mut in_comment = false;
    for (idx, line) in src.lines().enumerate() {
        let lineno = idx + 1;
        let mut rest = line;
        if in_comment {
            match rest.find("*/") {
                Some(end) => {
                    rest = &rest[end + 2..];
                    in_comment = false;
                }
                None => continue,
            }
        }
        if !in_style {
            match rest.to_ascii_lowercase().find("<style") {
                Some(pos) => {
                    in_style = true;
                    rest = &rest[pos..];
                    if let Some(end) = rest.find('>') {
                        rest = &rest[end + 1..];
                    } else {
                        continue;
                    }
                }
                None => continue,
            }
        }
        if let Some(end) = rest.to_ascii_lowercase().find("</style") {
            rest = &rest[..end];
        }
        loop {
            match rest.find("/*") {
                Some(start) => {
                    let before = rest[..start].trim();
                    if !before.is_empty() {
                        out.push((lineno, before.to_string()));
                    }
                    match rest[start + 2..].find("*/") {
                        Some(end) => rest = &rest[start + 2 + end + 2..],
                        None => {
                            in_comment = true;
                            break;
                        }
                    }
                }
                None => {
                    let trimmed = rest.trim();
                    if !trimmed.is_empty() {
                        out.push((lineno, trimmed.to_string()));
                    }
                    break;
                }
            }
        }
        if rest.to_ascii_lowercase().contains("</style") {
            in_style = false;
            in_comment = false;
        }
    }
    out
}

fn ui_words_and_enums(
    files: &[std::path::PathBuf],
    root: &Path,
    allowlist: &Exemptions,
    waived: &Exemptions,
    rep: &mut Report,
) {
    let mut checked = 0;
    for file in files {
        let path = rel(root, file);
        let src = scan::read(file);
        for (lineno, text) in visible_text(&src) {
            checked += 1;
            for word in BANNED_UI_WORDS {
                if text.contains(word) && !exempt("D-UI-WORD", &path, allowlist, waived) {
                    rep.errors.push(format!(
                        "D-UI-WORD {path}:{lineno} 用户可见文本含「{word}」：{}",
                        truncate(&text)
                    ));
                }
            }
            for word in BARE_ENUM_WORDS {
                if has_whole_word(&text, word) && !exempt("D-UI-ENUM", &path, allowlist, waived) {
                    rep.errors.push(format!(
                        "D-UI-ENUM {path}:{lineno} 裸英文术语 `{word}` 进入界面：{}",
                        truncate(&text)
                    ));
                }
            }
        }
    }
    rep.rows.push(format!(
        "  D-UI-WORD / D-UI-ENUM：检查 {checked} 处可见文本"
    ));
}

fn vue_style_rules(
    files: &[std::path::PathBuf],
    root: &Path,
    allowlist: &Exemptions,
    waived: &Exemptions,
    rep: &mut Report,
) {
    let mut checked = 0;
    for file in files {
        let path = rel(root, file);
        let src = scan::read(file);
        for (lineno, line) in style_lines(&src) {
            checked += 1;
            if !exempt("D-UI-COLOR", &path, allowlist, waived) && has_color_literal(&line) {
                rep.errors.push(format!(
                    "D-UI-COLOR {path}:{lineno} .vue 里硬编码色值，请用 tokens.css 变量：{}",
                    truncate(&line)
                ));
            }
            if !exempt("D-UI-IMPORTANT", &path, allowlist, waived) && line.contains("!important") {
                rep.errors.push(format!(
                    "D-UI-IMPORTANT {path}:{lineno} 禁止 `!important`：{}",
                    truncate(&line)
                ));
            }
        }
    }
    rep.rows.push(format!(
        "  D-UI-COLOR / D-UI-IMPORTANT：检查 {checked} 行样式"
    ));
}

fn static_status(
    files: &[std::path::PathBuf],
    root: &Path,
    allowlist: &Exemptions,
    waived: &Exemptions,
    rep: &mut Report,
) {
    let mut checked = 0;
    for file in files {
        let path = rel(root, file);
        let src = scan::read(file);
        let lines: Vec<&str> = src.lines().collect();
        for (lineno, text) in visible_text(&src) {
            for phrase in STATUS_PHRASES {
                if !text.contains(phrase) {
                    continue;
                }
                checked += 1;
                if exempt("D-STATIC-STATUS", &path, allowlist, waived) {
                    continue;
                }
                // 证伪：同一处附近必须既有 v-if 守卫，又引用 health / probe 探活来源
                let lo = lineno.saturating_sub(4);
                let hi = (lineno + 1).min(lines.len());
                let ctx = lines[lo..hi].join("\n");
                let health_bound = ctx.to_ascii_lowercase().contains("health")
                    || ctx.to_ascii_lowercase().contains("probe");
                if !(health_bound && ctx.contains("v-if")) {
                    rep.errors.push(format!(
                        "D-STATIC-STATUS {path}:{lineno} 静态状态「{phrase}」没有绑定探活结果：{}",
                        truncate(&text)
                    ));
                }
            }
        }
    }
    rep.rows
        .push(format!("  D-STATIC-STATUS：检查 {checked} 处状态文案"));
}

fn test_companions(root: &Path, allowlist: &Exemptions, waived: &Exemptions, rep: &mut Report) {
    let views_dir = root.join("frontend/src/views");
    let mut new_views = 0;
    for file in scan::files(&views_dir, "", "vue") {
        let stem = file
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        if LEGACY_VIEWS.contains(&stem.as_str()) {
            continue;
        }
        new_views += 1;
        let spec = views_dir.join("__tests__").join(format!("{stem}.spec.ts"));
        let path = rel(root, &file);
        if !spec.is_file() && !exempt("D-TEST-VIEW", &path, allowlist, waived) {
            rep.errors.push(format!(
                "D-TEST-VIEW {path} 是新增视图，缺少 {} 或豁免",
                rel(root, &spec)
            ));
        }
    }

    let mut test_files = scan::files(&root.join("frontend/src"), "", "ts");
    test_files.retain(|f| f.to_string_lossy().contains(".spec.ts"));
    test_files.extend(scan::files(&root.join("backend/tests"), "", "rs"));
    let mut signals = 0;
    for file in test_files {
        let path = rel(root, &file);
        let src = scan::read(&file);
        for (idx, line) in src.lines().enumerate() {
            let lineno = idx + 1;
            let trimmed = line.trim();
            let is_comment = trimmed.starts_with("//") || trimmed.starts_with('*');
            let skip = [
                "it.skip(",
                "test.skip(",
                "describe.skip(",
                "it.todo(",
                "test.todo(",
            ]
            .iter()
            .any(|s| trimmed.contains(s))
                || trimmed == "#[ignore]";
            let commented_assert = is_comment
                && (trimmed.contains("expect(")
                    || trimmed.contains("assert!(")
                    || trimmed.contains("assert_eq!(")
                    || trimmed.contains("assert_ne!("));
            if skip || commented_assert {
                signals += 1;
                if !exempt("D-TEST-SKIP", &path, allowlist, waived) {
                    rep.errors.push(format!(
                        "D-TEST-SKIP {path}:{lineno} 测试侥幸信号：{}",
                        truncate(trimmed)
                    ));
                }
            }
        }
    }
    rep.rows.push(format!(
        "  D-TEST-VIEW / D-TEST-SKIP：新增视图 {new_views} 个，测试侥幸信号 {signals} 处"
    ));
}

fn consistency(root: &Path, allowlist: &Exemptions, waived: &Exemptions, rep: &mut Report) {
    let mut checked = 0;

    // 1) 爬虫评分七档默认值：backend/src/bot.rs::BotScores::default ↔ SettingsView.vue
    let bot = scan::read(&root.join("backend/src/bot.rs"));
    let settings = scan::read(&root.join("frontend/src/views/SettingsView.vue"));
    if let Some(pos) = bot.find("impl Default for ScoreConfig") {
        let tail = &bot[pos..];
        for (rs_key, vue_key) in CONSISTENCY_KEYS {
            let backend_val = field_number(tail, &format!("{rs_key}:"));
            let frontend_val = field_number(&settings, &format!("{vue_key}:"));
            if let (Some(b), Some(f)) = (backend_val, frontend_val) {
                checked += 1;
                if b != f
                    && !exempt(
                        "D-CONSISTENCY",
                        "frontend/src/views/SettingsView.vue",
                        allowlist,
                        waived,
                    )
                {
                    rep.errors.push(format!(
                        "D-CONSISTENCY bot.rs:{rs_key}={b} 与 SettingsView.vue:{vue_key}={f} 不一致"
                    ));
                }
            }
        }
    }

    // 2) 上传单文件上限：backend/src/files.rs::MAX_FILE_BYTES ↔ FilesView.vue
    let files_rs = scan::read(&root.join("backend/src/files.rs"));
    let files_vue = scan::read(&root.join("frontend/src/views/FilesView.vue"));
    if let (Some(b), Some(f)) = (
        const_expr_value(&files_rs, "MAX_FILE_BYTES"),
        after_token_value(&files_vue, "file.size >"),
    ) {
        checked += 1;
        if b != f
            && !exempt(
                "D-CONSISTENCY",
                "frontend/src/views/FilesView.vue",
                allowlist,
                waived,
            )
        {
            rep.errors.push(format!(
                "D-CONSISTENCY files.rs:MAX_FILE_BYTES={b} 与 FilesView.vue 上传上限={f} 不一致"
            ));
        }
    }

    // 3) 缓存体上限：backend/src/config.rs::MAX_BODY_BYTES ↔ SettingsView.vue :max
    let config_rs = scan::read(&root.join("backend/src/config.rs"));
    if let (Some(b), Some(f)) = (
        const_expr_value(&config_rs, "MAX_BODY_BYTES"),
        max_near(&settings, "cacheMaxBodyBytes"),
    ) {
        checked += 1;
        if b != f
            && !exempt(
                "D-CONSISTENCY",
                "frontend/src/views/SettingsView.vue",
                allowlist,
                waived,
            )
        {
            rep.errors.push(format!(
                "D-CONSISTENCY config.rs:MAX_BODY_BYTES={b} 与 SettingsView.vue 缓存上限={f} 不一致"
            ));
        }
    }
    rep.rows
        .push(format!("  D-CONSISTENCY：核对 {checked} 组前后端常量"));
}

// ── 纯函数辅助 ──────────────────────────────────────────────────────────

fn truncate(s: &str) -> String {
    let s = s.replace('\n', " ");
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 80 {
        s
    } else {
        format!("{}…", chars[..80].iter().collect::<String>())
    }
}

/// ASCII 词边界匹配，避免 `block` 命中 `blocked`、`hit` 命中 `white`。
pub fn has_whole_word(text: &str, word: &str) -> bool {
    let needle = word.to_ascii_lowercase();
    let hay = text.to_ascii_lowercase();
    let mut from = 0;
    while let Some(rel) = hay[from..].find(&needle) {
        let start = from + rel;
        let end = start + needle.len();
        let before = hay[..start].chars().next_back();
        let after = hay[end..].chars().next();
        // 连字符连接的标识符（block-admin、ua~test）属于配置示例，不是界面枚举文案
        let left_ok = before.is_none_or(|c| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-'));
        let right_ok = after.is_none_or(|c| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-'));
        if left_ok && right_ok {
            return true;
        }
        from = end.max(from + 1);
    }
    false
}

/// 只认常见的 CSS 颜色字面量；`var(--x)` / `transparent` / `currentColor` 不算。
pub fn has_color_literal(line: &str) -> bool {
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'#' && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric()) {
            let hex_len = bytes[i + 1..]
                .iter()
                .take_while(|c| c.is_ascii_hexdigit())
                .count();
            let next = bytes.get(i + 1 + hex_len).copied();
            if matches!(hex_len, 3 | 4 | 6 | 8)
                && next.is_none_or(|c| !c.is_ascii_alphanumeric() && c != b'-')
            {
                return true;
            }
        }
    }
    ["rgb(", "rgba(", "hsl(", "hsla("]
        .iter()
        .any(|f| line.to_ascii_lowercase().contains(f))
}

fn field_number(src: &str, key: &str) -> Option<u64> {
    let pos = src.find(key)?;
    let rest = src[pos + key.len()..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// 解析 `N`、`N * 1024 * 1024` 这类编译期/前端写死的大小常量。
fn expr_value(expr: &str) -> Option<u64> {
    let mut total: u64 = 1;
    let mut has_number = false;
    for part in expr.split('*') {
        let p = part.trim();
        let n: u64 = p.parse().ok()?;
        has_number = true;
        total = total.checked_mul(n)?;
    }
    has_number.then_some(total)
}

fn const_expr_value(src: &str, name: &str) -> Option<u64> {
    let key = format!("const {name}:");
    let pos = src.find(&key)?;
    let rest = &src[pos + key.len()..];
    let eq = rest.find('=')?;
    let semi = rest[eq + 1..].find(';')?;
    expr_value(&rest[eq + 1..eq + 1 + semi])
}

fn after_token_value(src: &str, token: &str) -> Option<u64> {
    let pos = src.find(token)?;
    let rest = src[pos + token.len()..].trim_start();
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c.is_ascii_whitespace() || c == '*'))
        .unwrap_or(rest.len());
    expr_value(&rest[..end])
}

/// 找 `cacheMaxBodyBytes` 所在控件（同一行或紧随其后的 2 行）的 `:max="..."`。
fn max_near(src: &str, anchor: &str) -> Option<u64> {
    let pos = src.find(anchor)?;
    let line_no = src[..pos].matches('\n').count();
    for line in src.lines().skip(line_no).take(3) {
        if let Some(rest) = line.split_once(":max=\"") {
            let val: String = rest.1.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(n) = val.parse() {
                return Some(n);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_text_strips_comments_script_and_style() {
        let src = "<!-- 一键部署 -->\n<div title=\"一键生成\">正文无缝</div>\n<script>const x='一键'; // 极致</script>\n<style>.a{color:#fff}</style>\n{{ 一键 }}";
        let text: Vec<String> = visible_text(src).into_iter().map(|(_, t)| t).collect();
        assert_eq!(text.join(" "), "一键生成 正文无缝");
        assert!(!text.join("").contains("{{"));
        assert!(!text.join("").contains("极致"));
    }

    #[test]
    fn bare_enum_matches_only_whole_words() {
        assert!(has_whole_word("动作 block 被拦截", "block"));
        assert!(!has_whole_word("blocked 请求", "block"));
        assert!(!has_whole_word("white-list", "hit"));
        assert!(has_whole_word("HIT / MISS", "hit"));
    }

    #[test]
    fn style_scan_ignores_comments_and_var() {
        assert!(has_color_literal("color: #fff;"));
        assert!(has_color_literal("background: rgba(0, 0, 0, 0.5);"));
        assert!(!has_color_literal("color: var(--text-1);"));
        assert!(!has_color_literal("border: 1px solid currentColor;"));
        let src = "<style>\n/* #fff !important */\n.a { color: var(--x); }\n</style>";
        assert!(style_lines(src).iter().all(|(_, l)| !l.contains("#fff")));
    }

    #[test]
    fn static_status_needs_health_probe_binding() {
        let bad = "<div><span>运行中</span></div>";
        let good =
            "<div v-if=\"healthOk\"><span>运行中</span></div>\n// healthOk 来自 /_console/health";
        assert!(visible_text(bad).iter().any(|(_, t)| t.contains("运行中")));
        assert!(visible_text(good).iter().any(|(_, t)| t.contains("运行中")));
        let bound = good.to_ascii_lowercase().contains("health") && good.contains("v-if");
        assert!(bound);
        let unbound = bad.to_ascii_lowercase().contains("health") && bad.contains("v-if");
        assert!(!unbound);
    }

    #[test]
    fn expr_value_parses_byte_limits() {
        assert_eq!(expr_value("1024 * 1024"), Some(1024 * 1024));
        assert_eq!(expr_value("16777216"), Some(16_777_216));
        assert_eq!(expr_value("10 * 1024 * 1024"), Some(10 * 1024 * 1024));
        assert_eq!(expr_value("not_a_number"), None);
    }

    #[test]
    fn consistency_parsers_read_repo_constants() {
        assert_eq!(
            const_expr_value(
                "pub const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;",
                "MAX_FILE_BYTES"
            ),
            Some(10 * 1024 * 1024)
        );
        assert_eq!(
            after_token_value("if (file.size > 10 * 1024 * 1024) {", "file.size >"),
            Some(10 * 1024 * 1024)
        );
        assert_eq!(
            field_number("Self {\n empty: 60,\n scanner: 95,\n}", "empty:"),
            Some(60)
        );
        assert_eq!(
            max_near("<n-input-number v-model:value=\"runtime.cacheMaxBodyBytes\" :min=\"1\" :max=\"16777216\" :step=\"65536\">", "cacheMaxBodyBytes"),
            Some(16_777_216)
        );
    }

    #[test]
    fn exemption_matches_rule_and_path_prefix() {
        let list = vec![("D-UI-COLOR".into(), "frontend/src/views/*".into())];
        assert!(exempt("D-UI-COLOR", "frontend/src/views/A.vue", &list, &[]));
        assert!(!exempt("D-UI-WORD", "frontend/src/views/A.vue", &list, &[]));
        assert!(!exempt(
            "D-UI-COLOR",
            "frontend/src/layouts/A.vue",
            &list,
            &[]
        ));
    }
}
