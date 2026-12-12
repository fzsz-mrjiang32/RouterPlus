//! 站点路由（数据面热路径）：按 Host + 路径前缀把请求转发到不同上游。
//!
//! 语义逐字对齐 Nest 侧 `gateway/site.service.ts` + `common/route.ts`，
//! 保证「同一条站点配置在 Nest 内核与 Rust 引擎里命中同一站点」：
//!   1) 精确域名  2) 通配域名（`*.example.com` / `.example.com`）  3) 兜底站点（无域名）
//!   同一优先级内 sourcePath 更长（更具体）者优先。
//!
//! 设计原则：
//! - 不可变快照：控制面整体下发，用 ArcSwap 原子替换，读路径无锁；
//! - 预归一化：域名/路径前缀在 compile 阶段算好，热路径只做字符串比较；
//! - 纯函数：normalize/host_matches/upstream_path 均可独立单测。
//!
//! 注意：engine 是被 NestJS 转发进来的「单一数据面端口」，端口绑定信息在
//! site.service 的 resolve() 里参与筛选；engine 侧不下发端口维度（出站只有
//! 一个监听端口），因此只按 Host + 路径前缀匹配，与 Nest 侧同端口语义一致。

use serde::{Deserialize, Serialize};

/// 一条站点路由（控制面下发的载荷，字段与 Site 的关键列对齐）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SiteRoute {
    /// 逗号/空白分隔的域名，如 "a.example.com,*.b.example.com"；空串=兜底站点
    pub server_names: String,
    /// 入站路径前缀（如 /fzsz）；空=不限路径
    pub source_path: String,
    /// 上游 scheme（http/https）
    pub target_scheme: String,
    /// 上游 host
    pub target_host: String,
    /// 上游端口
    pub target_port: u16,
    /// 上游路径前缀（如 /boeyuLogs）
    pub target_path: String,
    /// 是否保留客户端原始 Host（默认改写为目标 Host）
    #[serde(default)]
    pub preserve_host: bool,
}

/// 预编译的站点：热路径只读取这些已归一化字段。
#[derive(Debug, Clone)]
struct CompiledSite {
    route: SiteRoute,
    /// 归一化后的域名列表（小写、无端口）
    names: Vec<String>,
    /// 归一化后的路径前缀（以 / 开头、无尾斜杠；空=不限）
    prefix: String,
}

/// 站点路由快照（不可变，整体替换）。
#[derive(Debug, Clone, Default)]
pub struct SiteRouteSet {
    /// 已按 sourcePath  specificity 降序预排序：同优先级内更具体的站点先命中
    sites: Vec<CompiledSite>,
}

impl SiteRouteSet {
    /// 从控制面下发的站点列表编译快照。输入顺序无关，内部按 specificity 排序。
    pub fn compile(mut routes: Vec<SiteRoute>) -> Self {
        let mut sites: Vec<CompiledSite> = routes
            .drain(..)
            .map(|route| {
                let names = split_names(&route.server_names);
                let prefix = normalize_prefix(&route.source_path);
                CompiledSite { route, names, prefix }
            })
            .collect();
        // sourcePath 更长者更具体（对齐 TS bySpecificity）；长度相同保持输入顺序（稳定排序）
        sites.sort_by(|a, b| b.prefix.len().cmp(&a.prefix.len()));
        Self { sites }
    }

    pub fn len(&self) -> usize {
        self.sites.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sites.is_empty()
    }

    /// 按 Host + 路径解析站点：精确域名 → 通配域名 → 兜底（无域名）。
    /// 传入的 raw_host 可能含端口（来自 Host 头），内部归一化。
    pub fn resolve(&self, raw_host: &str, path: &str) -> Option<&SiteRoute> {
        let host = normalize_host(raw_host);
        let eligible: Vec<&CompiledSite> = self
            .sites
            .iter()
            .filter(|s| path_matches_site(&s.prefix, path))
            .collect();

        // 1) 精确域名：非通配、非点前缀，且等于 host
        if let Some(s) = eligible.iter().find(|s| {
            s.names
                .iter()
                .any(|n| !n.starts_with('*') && !n.starts_with('.') && n == &host)
        }) {
            return Some(&s.route);
        }
        // 2) 通配域名
        if let Some(s) = eligible.iter().find(|s| {
            s.names
                .iter()
                .any(|n| (n.starts_with('*') || n.starts_with('.')) && host_matches(n, &host))
        }) {
            return Some(&s.route);
        }
        // 3) 兜底站点：serverNames 为空
        if let Some(s) = eligible.iter().find(|s| s.names.is_empty()) {
            return Some(&s.route);
        }
        None
    }
}

/// host 归一：小写、去端口、去尾部点、IPv6 去方括号（对齐 TS normalizeHost）。
pub fn normalize_host(raw: &str) -> String {
    let mut h = raw.trim().to_lowercase();
    if h.starts_with('[') {
        if let Some(end) = h.find(']') {
            return h[1..end].to_string();
        }
        return h;
    }
    if let Some(colon) = h.rfind(':') {
        // 只有一个冒号才当作 host:port（多冒号是裸 IPv6）
        if h[..colon].find(':').is_none() {
            h.truncate(colon);
        }
    }
    h.trim_end_matches('.').to_string()
}

/// 逗号/空白分隔的域名列表（对齐 TS splitHostPatterns）。
pub fn split_names(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c.is_whitespace())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 通配符匹配（对齐 TS hostMatches）：`*.example.com` 匹配子域但不匹配裸域。
pub fn host_matches(pattern: &str, host: &str) -> bool {
    let p = pattern.trim().to_lowercase();
    if p.is_empty() {
        return false;
    }
    if p == host || p == "*" {
        return true;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        return host.ends_with(suffix) && host.len() > suffix.len();
    }
    if let Some(suffix) = p.strip_prefix('.') {
        return host.ends_with(suffix) && host.len() > suffix.len();
    }
    false
}

/// 去掉首尾斜杠（对齐 TS trimSlashes）。
fn trim_slashes(p: &str) -> &str {
    p.trim().trim_matches('/')
}

/// 规范化路径前缀（对齐 TS normalizePrefix）：保证 / 开头、无尾斜杠，空/`/` 归零。
pub fn normalize_prefix(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() || s == "/" {
        return String::new();
    }
    format!("/{}", trim_slashes(s))
}

/// 入站路径是否落在该站点前缀下（对齐 TS pathMatchesSite）。
pub fn path_matches_site(prefix: &str, path: &str) -> bool {
    if prefix.is_empty() {
        return true;
    }
    let p = format!("/{}", trim_slashes(path));
    p == prefix || p.starts_with(&format!("{prefix}/"))
}

/// 上游完整 base（对齐 TS siteUpstreamBase：不含 targetPath，避免绝对路径替换目录）。
pub fn site_upstream_base(route: &SiteRoute) -> String {
    format!("{}://{}:{}", route.target_scheme, route.target_host, route.target_port)
}

/// 计算转发到上游的路径（对齐 TS upstreamPathFor）：
/// `/fzsz/a/b` + sourcePath=/fzsz + targetPath=/boeyuLogs → `/boeyuLogs/a/b`
pub fn upstream_path_for(route: &SiteRoute, path: &str) -> String {
    let prefix = normalize_prefix(&route.source_path);
    let target = normalize_prefix(&route.target_path);
    let mut rest = format!("/{}", trim_slashes(path));
    // 只在目录边界剥离：/fzsz 不能把 /fzsz2 削成 /2
    if !prefix.is_empty() && (rest == prefix || rest.starts_with(&format!("{prefix}/"))) {
        rest = rest[prefix.len()..].to_string();
        if rest.is_empty() {
            rest = "/".to_string();
        }
    }
    if !rest.starts_with('/') {
        rest.insert(0, '/');
    }
    if target.is_empty() {
        return rest;
    }
    if rest == "/" {
        format!("{target}/")
    } else {
        format!("{target}{rest}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(hosts: &str, src: &str, tgt: &str) -> SiteRoute {
        SiteRoute {
            server_names: hosts.into(),
            source_path: src.into(),
            target_scheme: "http".into(),
            target_host: "upstream.local".into(),
            target_port: 8080,
            target_path: tgt.into(),
            preserve_host: false,
        }
    }

    #[test]
    fn normalize_host_strips_port_case_and_dot() {
        assert_eq!(normalize_host("A.Example.COM.:8443"), "a.example.com");
        assert_eq!(normalize_host("a.example.com"), "a.example.com");
        assert_eq!(normalize_host("[::1]:8080"), "::1");
    }

    #[test]
    fn host_matches_exact_wildcard_and_dot() {
        assert!(host_matches("a.example.com", "a.example.com"));
        assert!(host_matches("*.example.com", "sub.example.com"));
        assert!(!host_matches("*.example.com", "example.com")); // 不匹配裸域（nginx 口径）
        assert!(host_matches(".example.com", "sub.example.com"));
        assert!(host_matches("*", "anything"));
    }

    #[test]
    fn resolve_prefers_exact_then_wildcard_then_fallback() {
        let set = SiteRouteSet::compile(vec![
            route("", "/", ""),                       // 兜底
            route("*.example.com", "/", "wild"),      // 通配
            route("a.example.com", "/", "exact"),     // 精确
        ]);
        assert_eq!(set.resolve("a.example.com", "/") .unwrap().target_path, "exact");
        assert_eq!(set.resolve("b.example.com", "/") .unwrap().target_path, "wild");
        assert_eq!(set.resolve("other.com", "/") .unwrap().target_path, "");
    }

    #[test]
    fn resolve_specific_source_path_wins() {
        let set = SiteRouteSet::compile(vec![
            route("a.com", "/", "root"),
            route("a.com", "/fzsz", "deep"),
        ]);
        assert_eq!(set.resolve("a.com", "/fzsz/x").unwrap().target_path, "deep");
        assert_eq!(set.resolve("a.com", "/other").unwrap().target_path, "root");
    }

    #[test]
    fn resolve_respects_source_path_boundary() {
        let set = SiteRouteSet::compile(vec![route("a.com", "/fzsz", "deep")]);
        assert!(set.resolve("a.com", "/fzsz2").is_none()); // /fzsz 不吞 /fzsz2
        assert!(set.resolve("a.com", "/fzsz/a").is_some());
    }

    #[test]
    fn upstream_path_rewrites_prefix() {
        let r = route("a.com", "/fzsz", "/boeyuLogs");
        assert_eq!(upstream_path_for(&r, "/fzsz/a/b"), "/boeyuLogs/a/b");
        assert_eq!(upstream_path_for(&r, "/fzsz"), "/boeyuLogs/");
        assert_eq!(site_upstream_base(&r), "http://upstream.local:8080");
    }
}
