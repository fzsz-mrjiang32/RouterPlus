//! Pages：把托管文件根下的一个目录挂到一个域名上（ADR 0005 第 2 步）。
//!
//! 边界：
//! - 只服务 GET / HEAD，其余方法一律 405（Pages 不是可写入口）；
//! - 永远不列目录：目录只会被解析成 `<dir>/index.html`，没有 index.html 就是 404；
//! - 路径安全完全复用 `files::safe_rel` / `files::resolve` / `O_NOFOLLOW`，
//!   因此 `..`、绝对路径、符号链接逃逸在这里同样被拒绝；
//! - `spa = true` 时，找不到文件回落到 `<dir>/index.html`（前端路由自己接管）。

use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Response, StatusCode};

use crate::files;
use crate::models::Page;

/// 已启用的 Page 快照：按 Host 精确匹配（Pages 不做通配，域名绑定是显式动作）。
#[derive(Clone, Debug, Default)]
pub struct PageTable {
    pages: Vec<Page>,
}

impl PageTable {
    pub fn compile(pages: &[Page]) -> Self {
        Self {
            pages: pages.iter().filter(|p| p.enabled).cloned().collect(),
        }
    }

    pub fn len(&self) -> usize {
        self.pages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    pub fn match_host(&self, host: &str) -> Option<&Page> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        self.pages.iter().find(|p| p.domain == host)
    }
}

/// 请求路径 → 相对 files 根的候选路径（不做任何文件系统访问）。
///
/// 规则：去掉查询串与前导 `/`；百分号解码；`/` 结尾或空路径补 `index.html`。
pub fn candidate(page_dir: &str, request_path: &str) -> Result<String, String> {
    let decoded = percent_encoding::percent_decode_str(request_path)
        .decode_utf8()
        .map_err(|_| "路径不是合法 UTF-8".to_string())?
        .to_string();
    let trimmed = decoded.trim_start_matches('/');
    let mut rel = if page_dir.is_empty() {
        PathBuf::new()
    } else {
        files::safe_rel(page_dir)?
    };
    if !trimmed.is_empty() {
        rel.push(trimmed);
    }
    // 目录请求（`/`、`/docs/`）一律落到 index.html：Pages 不列目录。
    let ends_with_slash = trimmed.is_empty() || trimmed.ends_with('/');
    if ends_with_slash {
        rel.push("index.html");
    }
    let rel = rel.to_string_lossy().replace('\\', "/");
    // 统一过一遍路径守卫：解码后的 `..`、绝对路径、空段、控制字符都在这里被拒绝。
    files::safe_rel(&rel)?;
    Ok(rel)
}

/// 静态响应：命中普通文件就回文件，命中目录就找它的 index.html，SPA 再兜一次底。
pub fn serve(root: &Path, page: &Page, method: &Method, request_path: &str) -> Response<Body> {
    if method != Method::GET && method != Method::HEAD {
        return status(
            StatusCode::METHOD_NOT_ALLOWED,
            "Pages 只接受 GET / HEAD",
            true,
        );
    }
    let rel = match candidate(&page.dir, request_path) {
        Ok(rel) => rel,
        Err(e) => return status(StatusCode::BAD_REQUEST, &e, false),
    };

    let mut found = read(root, &rel);
    // 目录（没有尾部斜杠的目录请求）：只找 index.html，不列目录。
    if found.is_err() && !rel.ends_with("index.html") {
        let nested = format!("{rel}/index.html");
        if let Ok(hit) = read(root, &nested) {
            found = Ok(hit);
        }
    }
    // SPA 兜底：整站回落到 <dir>/index.html
    if found.is_err() && page.spa {
        let index = if page.dir.is_empty() {
            "index.html".to_string()
        } else {
            format!("{}/index.html", page.dir.trim_end_matches('/'))
        };
        if let Ok(hit) = read(root, &index) {
            found = Ok(hit);
        }
    }

    match found {
        Ok((bytes, mime)) => {
            let mut resp = Response::new(if method == Method::HEAD {
                Body::empty()
            } else {
                Body::from(bytes.clone())
            });
            let headers = resp.headers_mut();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            if let Ok(v) = HeaderValue::from_str(&bytes.len().to_string()) {
                headers.insert(header::CONTENT_LENGTH, v);
            }
            headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=0, must-revalidate"),
            );
            resp
        }
        // 不区分「文件不存在」与「路径不合法」：Pages 不向客户端暴露内部路径细节。
        Err(_) => status(StatusCode::NOT_FOUND, "页面不存在", false),
    }
}

/// 读一个普通文件；目录、符号链接、越界路径都算失败。
fn read(root: &Path, rel: &str) -> Result<(Vec<u8>, &'static str), String> {
    let (mut file, _len) = files::open_file(root, rel)?;
    use std::io::Read;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("读取失败：{e}"))?;
    let mime = files::mime_for(rel);
    Ok((bytes, mime))
}

fn status(code: StatusCode, msg: &str, allow_header: bool) -> Response<Body> {
    let mut resp = Response::new(Body::from(msg.to_string()));
    *resp.status_mut() = code;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    if allow_header {
        resp.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_requests_resolve_to_index() {
        assert_eq!(candidate("", "/").unwrap(), "index.html");
        assert_eq!(candidate("site", "/").unwrap(), "site/index.html");
        assert_eq!(candidate("site", "/docs/").unwrap(), "site/docs/index.html");
        assert_eq!(candidate("site", "/a.js").unwrap(), "site/a.js");
    }

    #[test]
    fn traversal_is_rejected_by_the_shared_path_guard() {
        assert!(candidate("site", "/../../etc/passwd").is_err());
        assert!(candidate("../etc", "/passwd").is_err());
    }

    #[test]
    fn percent_encoded_paths_are_decoded_once() {
        assert_eq!(candidate("", "/a%20b.txt").unwrap(), "a b.txt");
    }

    #[test]
    fn only_enabled_pages_match() {
        let pages = vec![
            Page {
                id: 1,
                domain: "on.local".into(),
                dir: String::new(),
                spa: false,
                enabled: true,
                created_at: 0,
                updated_at: 0,
                site_id: None,
                ready: false,
            },
            Page {
                id: 2,
                domain: "off.local".into(),
                dir: String::new(),
                spa: false,
                enabled: false,
                created_at: 0,
                updated_at: 0,
                site_id: None,
                ready: false,
            },
        ];
        let table = PageTable::compile(&pages);
        assert!(table.match_host("ON.local.").is_some());
        assert!(table.match_host("off.local").is_none());
    }
}
