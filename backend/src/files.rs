//! 托管文件：根固定在 `<data_dir>/files`，只接受相对路径。
//!
//! 安全边界（ADR 0005）：
//! - 逐段校验，拒绝 `..` / `.` / 绝对路径 / 反斜杠 / 控制字符；
//! - 打开文件用 `O_NOFOLLOW`，列目录遇到符号链接只展示、不跟随；
//! - 单文件 ≤ 10 MiB，只做列举 / 建目录 / 上传 / 下载 / 删除，不做在线编辑。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;

// 编译期不变量：上传上限为 0 会让所有上传失败，但 UI 仍显示上传入口（假成功反面的假失败）。
const _: () = assert!(MAX_FILE_BYTES > 0, "单文件上传上限必须为正");

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    /// 相对根目录的路径
    pub path: String,
    pub dir: bool,
    pub size: i64,
    pub modified: i64,
    /// 符号链接只展示，不跟随
    pub symlink: bool,
}

pub fn root(data_dir: &Path) -> PathBuf {
    data_dir.join("files")
}

/// 相对路径 → 安全的 PathBuf；`""` 表示根目录。
pub fn safe_rel(raw: &str) -> Result<PathBuf, String> {
    if raw.starts_with('/') {
        return Err("不允许绝对路径".into());
    }
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(PathBuf::new());
    }
    let mut out = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() {
            return Err("路径里不能有空段".into());
        }
        if segment == "." || segment == ".." {
            return Err("路径不能包含 . 或 ..".into());
        }
        if segment.contains('\\') || segment.contains('\0') {
            return Err("路径包含非法字符".into());
        }
        if segment.chars().any(|c| c.is_control()) {
            return Err("路径包含控制字符".into());
        }
        if segment.len() > 255 {
            return Err("路径段过长".into());
        }
        out.push(segment);
    }
    Ok(out)
}

/// 解析到绝对路径，并确认沿途没有符号链接（已存在的部分）。
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = safe_rel(rel)?;
    let mut current = root.to_path_buf();
    for segment in rel.iter() {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("不允许通过符号链接访问".into())
            }
            _ => {}
        }
    }
    Ok(root.join(rel))
}

/// 只允许在已存在的目录里建一层子目录 / 上传文件。
pub fn ensure_parent_dir(root: &Path, rel: &Path) -> Result<(), String> {
    let Some(parent) = rel.parent() else {
        return Ok(());
    };
    let dir = root.join(parent);
    match fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => Ok(()),
        Ok(_) => Err("父路径不是目录".into()),
        Err(_) => Err("父目录不存在".into()),
    }
}

pub fn list(root: &Path, rel: &str) -> Result<Vec<FileEntry>, String> {
    let dir = resolve(root, rel)?;
    let base = safe_rel(rel)?;
    let entries = fs::read_dir(&dir).map_err(|e| format!("读取目录失败：{e}"))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let symlink = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
        let child = base.join(&name);
        out.push(FileEntry {
            name,
            path: child.to_string_lossy().replace('\\', "/"),
            dir: meta.is_dir() && !symlink,
            size: if meta.is_file() { meta.len() as i64 } else { 0 },
            modified: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0),
            symlink,
        });
    }
    out.sort_by(|a, b| (b.dir, a.name.to_lowercase()).cmp(&(a.dir, b.name.to_lowercase())));
    Ok(out)
}

pub fn create_dir(root: &Path, rel: &str) -> Result<(), String> {
    let target = resolve(root, rel)?;
    ensure_parent_dir(root, &safe_rel(rel)?)?;
    fs::create_dir(&target).map_err(|e| match e.kind() {
        io::ErrorKind::AlreadyExists => "目录已存在".to_string(),
        _ => format!("创建目录失败：{e}"),
    })
}

/// 创建新文件（不覆盖）；`name` 只能是单段文件名。
pub fn create_file(root: &Path, dir_rel: &str, name: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("文件超过 10 MiB".into());
    }
    let name_rel = safe_rel(name)?;
    if name_rel.components().count() != 1 {
        return Err("文件名不能包含目录".into());
    }
    let dir = resolve(root, dir_rel)?;
    let meta = fs::symlink_metadata(&dir).map_err(|_| "目标目录不存在".to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("目标不是目录".into());
    }
    let target = dir.join(&name_rel);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    use std::io::Write;
    let mut file = opts.open(&target).map_err(|e| match e.kind() {
        io::ErrorKind::AlreadyExists => "同名文件已存在".to_string(),
        _ => format!("写入失败：{e}"),
    })?;
    file.write_all(bytes)
        .map_err(|e| format!("写入失败：{e}"))?;
    Ok(format!("{dir_rel}/{name}")
        .trim_start_matches('/')
        .to_string())
}

/// 打开文件用于下载（拒绝符号链接与目录）。
pub fn open_file(root: &Path, rel: &str) -> Result<(fs::File, u64), String> {
    let path = resolve(root, rel)?;
    let meta = fs::symlink_metadata(&path).map_err(|_| "文件不存在".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("只能下载普通文件".into());
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&path).map_err(|e| format!("打开失败：{e}"))?;
    Ok((file, meta.len()))
}

pub fn delete(root: &Path, rel: &str) -> Result<(), String> {
    if safe_rel(rel)?.as_os_str().is_empty() {
        return Err("不能删除根目录".into());
    }
    let target = resolve(root, rel)?;
    let meta = fs::symlink_metadata(&target).map_err(|_| "路径不存在".to_string())?;
    if meta.is_dir() && !meta.file_type().is_symlink() {
        fs::remove_dir(&target).map_err(|e| format!("目录非空或无法删除：{e}"))
    } else {
        fs::remove_file(&target).map_err(|e| format!("删除失败：{e}"))
    }
}

/// 按扩展名给 Content-Type：控制台静态资源与 Pages 共用同一张表。
pub fn mime_for(rel: &str) -> &'static str {
    match Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        assert!(safe_rel("../etc/passwd").is_err());
        assert!(safe_rel("a/../../b").is_err());
        assert!(safe_rel("/etc/passwd").is_err());
        assert!(safe_rel("a//b").is_err());
        assert!(safe_rel("a\\b").is_err());
        assert!(safe_rel("ok/dir/file.txt").is_ok());
        assert!(safe_rel("").is_ok());
    }

    #[test]
    fn symlink_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("ok.txt"), b"ok").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", root.join("escape")).unwrap();
        #[cfg(unix)]
        {
            assert!(resolve(root, "escape/passwd").is_err());
            assert!(list(root, "")
                .unwrap()
                .iter()
                .any(|e| e.name == "escape" && e.symlink));
        }
    }
}
