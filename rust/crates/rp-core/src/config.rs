use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 全局配置。优先级：环境变量 > `rp.json` > 内置默认值。
/// 五个进程各自加载同一份，但只读取自己关心的段。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// 数据目录（SQLite、生成的管理员口令、日志）
    pub data_dir: String,
    /// 运行时目录（unix socket、pid 文件）
    pub run_dir: String,
    pub log_level: String,
    pub sqlite: SqliteConfig,
    pub engine: EngineConfig,
    pub panel: PanelConfig,
    pub static_service: StaticConfig,
    pub ban: BanConfig,
    pub anomaly: AnomalyConfig,
    pub kernel: KernelConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct SqliteConfig {
    /// 留空 = `{data_dir}/routerplus.db`
    pub db_path: String,
    pub busy_timeout_ms: u64,
    /// 过期封禁清理间隔（秒）
    pub sweep_interval_secs: u64,
    /// 兼容导入的旧 Prisma 库路径（存在且新库为空时自动导入）
    pub legacy_db_path: String,
    /// 流量明细保留天数（0 = 不清理）
    pub traffic_log_retention_days: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct EngineConfig {
    /// 数据面监听地址（代理入口，明文 HTTP）
    pub listen: String,
    /// TLS 监听地址（HTTPS 代理入口）；留空 = 不启用 TLS 终止
    pub https_listen: String,
    /// TLS 握手超时（毫秒）：慢握手会长期占用连接槽，超时即断
    pub tls_handshake_timeout_ms: u64,
    /// 控制面/指标地址（仅本机）
    pub admin_listen: String,
    pub upstream_connect_timeout_ms: u64,
    pub upstream_header_timeout_ms: u64,
    pub upstream_idle_timeout_ms: u64,
    /// 全局最大并发连接；超出直接 503，避免 accept 队列堆积把 p95 拉爆
    pub max_connections: usize,
    /// 单 IP 最大并发连接
    pub max_connections_per_ip: usize,
    /// 未匹配站点时的兜底上游（空 = 直接 404）
    pub default_upstream: String,
    /// 流量明细采样率 0.0~1.0（0 = 不记录明细；默认 1% 以控制低配设备负载）
    pub traffic_log_sample_rate: f64,
    /// 单次 flush 最多上报的明细条数（防止突发流量打爆 sqlite 单 actor）
    pub traffic_log_max_per_flush: usize,
    /// CDN 响应缓存条目上限（超出按 LRU 淘汰）
    pub cache_max_entries: usize,
    /// 单条可缓存响应体上限（字节；超出不缓存，仍正常透传）
    pub cache_max_body_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct PanelConfig {
    pub listen: String,
    /// 管理员口令；空 = 首次启动生成并写到 `{data_dir}/admin-password`
    pub admin_password: String,
    /// 静态文件服务地址（管理面板把非 /api 请求反代到这里）
    pub static_upstream: String,
    /// 控制台挂载前缀（默认 `/_console`）。数据面引擎按此前缀把请求分流到
    /// 管理面板（API/GraphQL/登录）与静态服务（资源与 SPA 回退）。
    pub console_path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct StaticConfig {
    pub listen: String,
    /// 前端构建产物目录（相对路径按仓库根解析）
    pub root: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct BanConfig {
    /// 手动/自动封禁默认时长（秒）
    pub default_ttl_secs: i64,
    pub max_ttl_secs: i64,
    /// 永不封禁的 CIDR 列表
    pub whitelist: Vec<String>,
    /// 是否写入内核态集合（nftables）
    pub kernel_enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AnomalyConfig {
    pub enabled: bool,
    /// 统计窗口（秒）
    pub window_secs: u64,
    /// 窗口内 404 达到该值 → 自动封禁
    pub not_found_threshold: u32,
    /// 窗口内 WAF 拦截达到该值 → 自动封禁
    pub waf_block_threshold: u32,
    /// 窗口内请求总数达到该值 → 自动封禁（兜底刷量）
    pub rate_threshold: u32,
    /// 自动封禁时长（秒）
    pub ban_secs: i64,
    /// 同时跟踪的 IP 上限（定容表，防 DDoS 打爆内存）
    pub max_tracked_ips: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct KernelConfig {
    pub enabled: bool,
    /// nftables 表名（inet 族）
    pub table: String,
    /// 挂载链的 hook：prerouting 更早，input 只拦本机
    pub hook: String,
    pub priority: i32,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            data_dir: "./data".into(),
            run_dir: "./run".into(),
            log_level: "info".into(),
            sqlite: SqliteConfig::default(),
            engine: EngineConfig::default(),
            panel: PanelConfig::default(),
            static_service: StaticConfig::default(),
            ban: BanConfig::default(),
            anomaly: AnomalyConfig::default(),
            kernel: KernelConfig::default(),
        }
    }
}

impl Default for SqliteConfig {
    fn default() -> Self {
        SqliteConfig {
            db_path: String::new(),
            busy_timeout_ms: 5000,
            sweep_interval_secs: 10,
            legacy_db_path: String::new(),
            traffic_log_retention_days: 7,
        }
    }
}

impl Default for EngineConfig {
    fn default() -> Self {
        EngineConfig {
            listen: "0.0.0.0:8080".into(),
            https_listen: String::new(),
            tls_handshake_timeout_ms: 10_000,
            admin_listen: "127.0.0.1:9090".into(),
            upstream_connect_timeout_ms: 3000,
            upstream_header_timeout_ms: 10_000,
            upstream_idle_timeout_ms: 30_000,
            max_connections: 8192,
            max_connections_per_ip: 128,
            default_upstream: String::new(),
            traffic_log_sample_rate: 0.01,
            traffic_log_max_per_flush: 500,
            cache_max_entries: 200,
            cache_max_body_bytes: 512 * 1024,
        }
    }
}

impl Default for PanelConfig {
    fn default() -> Self {
        PanelConfig {
            listen: "127.0.0.1:8081".into(),
            admin_password: String::new(),
            static_upstream: "http://127.0.0.1:8083".into(),
            console_path: "/_console".into(),
        }
    }
}

impl Default for StaticConfig {
    fn default() -> Self {
        StaticConfig {
            listen: "127.0.0.1:8083".into(),
            root: "packages/web/dist".into(),
        }
    }
}

impl Default for BanConfig {
    fn default() -> Self {
        BanConfig {
            default_ttl_secs: 3600,
            max_ttl_secs: 30 * 24 * 3600,
            whitelist: vec![],
            kernel_enabled: true,
        }
    }
}

impl Default for AnomalyConfig {
    fn default() -> Self {
        AnomalyConfig {
            enabled: true,
            window_secs: 60,
            not_found_threshold: 50,
            waf_block_threshold: 20,
            rate_threshold: 600,
            ban_secs: 600,
            max_tracked_ips: 100_000,
        }
    }
}

impl Default for KernelConfig {
    fn default() -> Self {
        KernelConfig {
            enabled: true,
            table: "rp_ban".into(),
            hook: "prerouting".into(),
            priority: -150,
        }
    }
}

/// 控制台前缀归一化：与旧 NestJS `normalizeConsolePath` 一致——
/// 空串或 `/` 回落默认 `/_console`，补齐前导 `/`、去掉尾部 `/`。
pub fn normalize_console_path(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() || t == "/" {
        return "/_console".into();
    }
    let mut p = t.trim_end_matches('/').to_string();
    if !p.starts_with('/') {
        p.insert(0, '/');
    }
    if p == "/" || p.is_empty() {
        "/_console".into()
    } else {
        p
    }
}

impl Config {
    /// 当前控制台挂载前缀（已归一化）。
    pub fn console_path(&self) -> String {
        normalize_console_path(&self.panel.console_path)
    }

    /// 加载配置：`RP_CONFIG` 指定的文件 > `rust/rp.json` > `rp.json`，随后叠加环境变量。
    pub fn load() -> Self {
        let mut cfg = Config::default();
        let candidates: Vec<PathBuf> = match std::env::var("RP_CONFIG") {
            Ok(p) if !p.is_empty() => vec![PathBuf::from(p)],
            _ => vec![PathBuf::from("rust/rp.json"), PathBuf::from("rp.json")],
        };
        for path in candidates {
            if path.exists() {
                match std::fs::read_to_string(&path) {
                    Ok(text) => match serde_json::from_str::<Config>(&text) {
                        Ok(c) => {
                            cfg = c;
                            break;
                        }
                        Err(e) => {
                            eprintln!("[config] 解析 {} 失败，使用默认值：{e}", path.display());
                        }
                    },
                    Err(e) => eprintln!("[config] 读取 {} 失败：{e}", path.display()),
                }
            }
        }
        cfg.apply_env();
        cfg.panel.console_path = normalize_console_path(&cfg.panel.console_path);
        cfg
    }

    pub fn apply_env(&mut self) {
        fn env(key: &str) -> Option<String> {
            std::env::var(key).ok().filter(|v| !v.is_empty())
        }
        if let Some(v) = env("RP_DATA_DIR") {
            self.data_dir = v;
        }
        if let Some(v) = env("RP_RUN_DIR") {
            self.run_dir = v;
        }
        if let Some(v) = env("RP_LOG_LEVEL") {
            self.log_level = v;
        }
        if let Some(v) = env("RP_ENGINE_ADDR") {
            self.engine.listen = v;
        }
        if let Some(v) = env("RP_HTTPS_LISTEN") {
            self.engine.https_listen = v;
        }
        if let Some(v) = env("RP_ENGINE_ADMIN_ADDR") {
            self.engine.admin_listen = v;
        }
        if let Some(v) = env("RP_TRAFFIC_LOG_SAMPLE_RATE").and_then(|v| v.parse::<f64>().ok()) {
            self.engine.traffic_log_sample_rate = v.clamp(0.0, 1.0);
        }
        if let Some(v) = env("RP_CACHE_MAX_ENTRIES").and_then(|v| v.parse::<usize>().ok()) {
            self.engine.cache_max_entries = v.max(1);
        }
        if let Some(v) = env("RP_CACHE_MAX_BODY_BYTES").and_then(|v| v.parse::<usize>().ok()) {
            self.engine.cache_max_body_bytes = v.max(1);
        }
        if let Some(v) = env("RP_TRAFFIC_LOG_RETENTION_DAYS").and_then(|v| v.parse::<i64>().ok()) {
            self.sqlite.traffic_log_retention_days = v.max(0);
        }
        if let Some(v) = env("RP_PANEL_ADDR") {
            self.panel.listen = v;
        }
        if let Some(v) = env("RP_STATIC_ADDR") {
            self.static_service.listen = v;
        }
        if let Some(v) = env("RP_STATIC_ROOT") {
            self.static_service.root = v;
        }
        if let Some(v) = env("RP_ADMIN_PASSWORD") {
            self.panel.admin_password = v;
        }
        if let Some(v) = env("RP_CONSOLE_PATH").or_else(|| env("CONSOLE_PATH")) {
            self.panel.console_path = normalize_console_path(&v);
        }
        if let Some(v) = env("RP_BAN_KERNEL") {
            let on = !(v == "0" || v.eq_ignore_ascii_case("false"));
            self.ban.kernel_enabled = on;
            self.kernel.enabled = on;
        }
        if let Some(v) = env("RP_BAN_WHITELIST") {
            self.ban.whitelist = v
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }

    pub fn db_path(&self) -> PathBuf {
        if self.sqlite.db_path.is_empty() {
            Path::new(&self.data_dir).join("routerplus.db")
        } else {
            PathBuf::from(&self.sqlite.db_path)
        }
    }

    /// 进程间通信 socket 路径
    pub fn sock_path(&self, name: &str) -> PathBuf {
        Path::new(&self.run_dir).join(format!("{name}.sock"))
    }

    pub fn pid_path(&self, name: &str) -> PathBuf {
        Path::new(&self.run_dir).join(format!("{name}.pid"))
    }
}
