use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;

/// 启动配置：`rp.toml` + 环境变量覆盖。
/// 业务配置（站点/规则/封禁等）全部在库里，这里只放进程级参数。
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct Config {
    /// 数据面监听（HTTP）
    pub listen: String,
    /// 数据面 TLS 监听；空串/缺省 = 关闭
    pub tls_listen: String,
    /// 管理面监听（默认只绑环回）
    pub admin_listen: String,
    /// 数据目录（SQLite、初始口令、证书）
    pub data_dir: PathBuf,
    /// 前端构建产物目录；不存在则不挂载静态资源
    pub web_dir: PathBuf,
    /// 流量明细采样率（0~1，1 = 全量）
    pub traffic_sample_rate: f64,
    /// 响应缓存条目上限 / 单条响应体上限
    pub cache_max_entries: usize,
    pub cache_max_body_bytes: usize,
    /// 日志级别
    pub log_level: String,
    /// 控制台挂载前缀
    pub console_path: String,
    /// 初始管理员口令（留空则首次启动生成随机口令写到 data/admin-password）
    pub admin_password: String,
    /// 反向代理白名单（IP/CIDR）：来自这些地址的 X-Forwarded-For 才被采信
    pub trusted_proxies: Vec<String>,
    /// 是否放行环回地址（封禁闸门）。生产默认放行本机，便于本机排障；
    /// 置 false 后 127.0.0.1 也会被封禁命中，测试与非本机部署更严格。
    pub ban_allow_loopback: bool,
    /// 边缘压缩：开启后按 Accept-Encoding 协商 gzip/br；低于閾值的响应不压
    pub compression_enabled: bool,
    pub compression_min_bytes: usize,
    /// 登录限速：窗口内最大失败次数 / 窗口秒数 / 首次锁定秒数 / 锁定上限秒数
    pub login_max_attempts: u32,
    pub login_window_secs: u64,
    pub login_lock_secs: u64,
    pub login_lock_max_secs: u64,
    /// 证据层：单条响应体最多采集多少字节（超过就只存摘要）
    #[serde(default = "default_capture_bytes")]
    pub capture_max_bytes: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: "0.0.0.0:8080".into(),
            tls_listen: "0.0.0.0:8443".into(),
            admin_listen: "127.0.0.1:8081".into(),
            data_dir: PathBuf::from("./data"),
            web_dir: PathBuf::from("../frontend/dist"),
            traffic_sample_rate: 0.05,
            cache_max_entries: 256,
            cache_max_body_bytes: 512 * 1024,
            log_level: "info".into(),
            console_path: "/_console".into(),
            admin_password: String::new(),
            trusted_proxies: Vec::new(),
            compression_enabled: true,
            compression_min_bytes: 1024,
            ban_allow_loopback: true,
            login_max_attempts: 5,
            login_window_secs: 300,
            login_lock_secs: 60,
            login_lock_max_secs: 1800,
            capture_max_bytes: 4096,
        }
    }
}

impl Config {
    /// 读取顺序：`RP_CONFIG` 指定文件 → `./rp.toml` → 默认值；随后叠加环境变量。
    pub fn load() -> anyhow::Result<Self> {
        let path = std::env::var("RP_CONFIG").unwrap_or_else(|_| "rp.toml".into());
        let mut cfg = if std::path::Path::new(&path).exists() {
            let text = std::fs::read_to_string(&path)?;
            toml::from_str(&text)?
        } else {
            Config::default()
        };
        cfg.apply_env();
        if cfg.console_path.is_empty() || !cfg.console_path.starts_with('/') {
            cfg.console_path = "/_console".into();
        }
        Ok(cfg)
    }

    fn apply_env(&mut self) {
        fn var(key: &str) -> Option<String> {
            std::env::var(key).ok().filter(|v| !v.is_empty())
        }
        if let Some(v) = var("RP_LISTEN") {
            self.listen = v;
        }
        if let Some(v) = var("RP_TLS_LISTEN") {
            self.tls_listen = v;
        }
        if let Some(v) = var("RP_ADMIN_LISTEN") {
            self.admin_listen = v;
        }
        if let Some(v) = var("RP_DATA_DIR") {
            self.data_dir = v.into();
        }
        if let Some(v) = var("RP_WEB_DIR") {
            self.web_dir = v.into();
        }
        if let Some(v) = var("RP_LOG_LEVEL") {
            self.log_level = v;
        }
        if let Some(v) = var("RP_CONSOLE_PATH") {
            self.console_path = v;
        }
        if let Some(v) = var("RP_ADMIN_PASSWORD") {
            self.admin_password = v;
        }
        if let Some(v) = var("RP_TRAFFIC_SAMPLE_RATE").and_then(|v| v.parse::<f64>().ok()) {
            self.traffic_sample_rate = v.clamp(0.0, 1.0);
        }
        if let Some(v) = var("RP_TRUSTED_PROXIES") {
            self.trusted_proxies = v
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
        }
        if let Some(v) = var("RP_BAN_ALLOW_LOOPBACK").and_then(|v| v.parse::<bool>().ok()) {
            self.ban_allow_loopback = v;
        }
    }

    pub fn listen_addr(&self) -> anyhow::Result<SocketAddr> {
        Ok(self.listen.parse()?)
    }

    pub fn admin_addr(&self) -> anyhow::Result<SocketAddr> {
        Ok(self.admin_listen.parse()?)
    }

    pub fn tls_addr(&self) -> Option<SocketAddr> {
        if self.tls_listen.trim().is_empty() {
            None
        } else {
            self.tls_listen.parse().ok()
        }
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("routerplus.db")
    }
}

/// 控制台路径规范化：去首尾空白与末尾斜杠，始终以 `/` 开头。
pub fn normalize_console_path(raw: &str) -> String {
    let s = raw.trim().trim_end_matches('/');
    if s.is_empty() || !s.starts_with('/') {
        "/_console".into()
    } else {
        s.into()
    }
}

/// 控制台路径校验：只允许单层/多层 ASCII 段，且不能抢占 API 或内部路由。
pub fn validate_console_path(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("控制台路径不能为空".into());
    }
    if raw == "/" {
        return Err("控制台路径不能是站点根路径 /".into());
    }
    if !raw.starts_with('/') {
        return Err("控制台路径必须以 / 开头".into());
    }
    let path = normalize_console_path(raw);
    if path.len() > 64 {
        return Err("控制台路径不能超过 64 个字符".into());
    }
    let first = path[1..].split('/').next().unwrap_or("");
    let reserved = [
        "api",
        "auth",
        "health",
        "graphql",
        "openapi.json",
        "system",
        "__rp_console",
    ];
    if reserved.contains(&first.to_ascii_lowercase().as_str()) {
        return Err(format!(
            "控制台路径的首段不能是 `{first}`（与内置路由冲突）"
        ));
    }
    if path[1..].split('/').any(|seg| {
        // `.` / `..` 会让路由与实际路径不一致（浏览器会自行规范化），等同把面板锁死
        seg.is_empty()
            || seg == "."
            || seg == ".."
            || !seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.~".contains(c))
    }) {
        return Err("控制台路径只能包含字母、数字与 - _ . ~，且不能有空段或 . / ..".into());
    }
    Ok(path)
}

fn default_capture_bytes() -> usize {
    4096
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_path_accepts_plain_segments() {
        assert_eq!(validate_console_path("/_console").unwrap(), "/_console");
        assert_eq!(validate_console_path("/panel/v2").unwrap(), "/panel/v2");
        // 末尾斜杠被规范化掉
        assert_eq!(validate_console_path("/panel/").unwrap(), "/panel");
    }

    #[test]
    fn console_path_rejects_traversal_and_relative() {
        assert!(validate_console_path("/../etc").is_err());
        assert!(validate_console_path("/a/../b").is_err());
        assert!(validate_console_path("/.").is_err());
        assert!(validate_console_path("panel").is_err());
        assert!(validate_console_path("").is_err());
        assert!(validate_console_path("/").is_err());
    }

    #[test]
    fn console_path_rejects_reserved_and_bad_chars() {
        assert!(validate_console_path("/api").is_err());
        assert!(validate_console_path("/System").is_err());
        assert!(validate_console_path("/a b").is_err());
        assert!(validate_console_path("/a//b").is_err());
    }
}
