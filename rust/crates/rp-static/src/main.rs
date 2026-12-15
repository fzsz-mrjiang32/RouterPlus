//! 静态文件服务进程：托管前端构建产物（packages/web/dist）。
//!
//! 与面板分进程的原因：前端产物更新频繁，静态服务可以独立重启/换目录，
//! 且静态请求不经过 API 进程的鉴权中间件，省掉一层无谓开销。

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use rp_core::config::Config;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;

struct StaticState {
    root: PathBuf,
    /// 控制台前缀（index.html 里的 `__CONSOLE_BASE_TOKEN__` 替换值）
    console_base: String,
}

fn main() {
    let cfg = Config::load();
    let filter = format!("rp_static={},info", cfg.log_level);
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_target(false)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(e) = rt.block_on(run(cfg)) {
        eprintln!("[rp-static] 启动失败：{e}");
        std::process::exit(1);
    }
}

/// 解析静态根目录：显式配置 > 仓库内常见位置 > 从 cwd 向上找
fn resolve_root(configured: &str) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![PathBuf::from(configured)];
    for p in ["packages/web/dist", "../packages/web/dist", "../../packages/web/dist", "dist"] {
        candidates.push(PathBuf::from(p));
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd.as_path());
        let mut depth = 0;
        while let Some(dir) = cur {
            candidates.push(dir.join("packages/web/dist"));
            if depth >= 4 {
                break;
            }
            cur = dir.parent();
            depth += 1;
        }
    }
    candidates.into_iter().find(|p| p.join("index.html").is_file())
}

async fn run(cfg: Config) -> Result<(), String> {
    let root = resolve_root(&cfg.static_service.root)
        .ok_or_else(|| format!("未找到前端产物目录（配置为 {}，且 packages/web/dist 不存在）", cfg.static_service.root))?;
    tracing::info!("静态根目录：{}", root.display());

    let state = Arc::new(StaticState { root, console_base: cfg.console_path() });
    let app = Router::new().fallback(serve).with_state(state);
    let listener = TcpListener::bind(&cfg.static_service.listen)
        .await
        .map_err(|e| format!("绑定 {} 失败：{e}", cfg.static_service.listen))?;
    if let Some(pid_path) = cfg.pid_path("static").to_str() {
        let _ = std::fs::write(pid_path, std::process::id().to_string());
    }
    tracing::info!("静态服务监听：{}", cfg.static_service.listen);

    tokio::select! {
        r = axum::serve(listener, app) => {
            if let Err(e) = r { tracing::warn!("静态服务退出：{e}"); }
        }
        _ = tokio::signal::ctrl_c() => tracing::info!("收到中断信号，退出"),
        _ = shutdown_signal() => tracing::info!("收到终止信号，退出"),
    }
    Ok(())
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "map" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// 把请求路径映射成根目录内的安全相对路径；含 `..`/反斜杠/绝对路径一律拒绝
fn safe_rel(path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(path);
    let trimmed = decoded.trim_start_matches('/');
    if trimmed.is_empty() {
        return Some(PathBuf::from("index.html"));
    }
    if trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(c) => out.push(c),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        return Some(PathBuf::from("index.html"));
    }
    Some(out)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn serve(
    State(st): State<Arc<StaticState>>,
    method: Method,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, "仅支持 GET/HEAD").into_response();
    }
    let path = uri.path();
    if path == "/health" {
        return axum::Json(serde_json::json!({"ok": true, "service": "static", "root": st.root.display().to_string()}))
            .into_response();
    }
    let Some(rel) = safe_rel(path) else {
        return (StatusCode::BAD_REQUEST, "非法路径").into_response();
    };
    let mut file = st.root.join(&rel);
    if !file.is_file() {
        // SPA 回退：无扩展名的路径交给 index.html（前端路由）
        let has_ext = rel.extension().is_some();
        if has_ext {
            return (StatusCode::NOT_FOUND, "资源不存在").into_response();
        }
        file = st.root.join("index.html");
        if !file.is_file() {
            return (StatusCode::NOT_FOUND, "index.html 不存在").into_response();
        }
    }
    let meta = match tokio::fs::metadata(&file).await {
        Ok(m) => m,
        Err(_) => return (StatusCode::NOT_FOUND, "资源不存在").into_response(),
    };
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let etag = format!("\"{:x}-{:x}\"", size, mtime);

    if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if inm.trim() == etag {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, etag)
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }
    }

    let is_asset = rel.starts_with("assets");
    let cache = if is_asset { "public, max-age=31536000, immutable" } else { "no-cache" };
    let ctype = content_type(&file);

    if method == Method::HEAD {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ctype)
            .header(header::CACHE_CONTROL, cache)
            .header(header::ETAG, etag)
            .header(header::CONTENT_LENGTH, size.to_string())
            .body(Body::empty())
            .unwrap_or_else(|_| Response::new(Body::empty()));
    }

    match tokio::fs::read(&file).await {
        Ok(mut bytes) => {
            // 与旧 NestJS 服务端渲染一致：把控制台前缀占位符替换成真实前缀（默认 /_console），
            // 前端据此拼出 /_console/auth/login、/_console/graphql 等请求路径。
            if file.file_name().and_then(|n| n.to_str()) == Some("index.html") {
                bytes = String::from_utf8_lossy(&bytes)
                    .replace("__CONSOLE_BASE_TOKEN__", st.console_base.trim_end_matches('/'))
                    .into_bytes();
            }
            Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ctype)
            .header(header::CACHE_CONTROL, cache)
            .header(header::ETAG, etag)
            .header(header::CONTENT_LENGTH, bytes.len().to_string())
            .body(Body::from(bytes))
            .unwrap_or_else(|_| Response::new(Body::empty()))
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, format!("读取失败：{e}")).into_response(),
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut s) = signal(SignalKind::terminate()) {
            s.recv().await;
            return;
        }
    }
    std::future::pending::<()>().await
}

#[allow(dead_code)]
fn _assert_header(_: HeaderValue) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_rel_blocks_traversal() {
        assert_eq!(safe_rel("/").unwrap(), PathBuf::from("index.html"));
        assert_eq!(safe_rel("/assets/a.js").unwrap(), PathBuf::from("assets/a.js"));
        assert!(safe_rel("/../etc/passwd").is_none());
        assert!(safe_rel("/a/../../b").is_none());
        assert!(safe_rel("/a%2f..%2f..%2fb").is_none());
    }

    #[test]
    fn content_types() {
        assert_eq!(content_type(Path::new("a.js")), "text/javascript; charset=utf-8");
        assert_eq!(content_type(Path::new("a.woff2")), "font/woff2");
        assert_eq!(content_type(Path::new("noext")), "application/octet-stream");
    }
}
