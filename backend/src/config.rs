use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::error::{AppError, AppResult};

/// 启动配置：`rp.toml` + 环境变量覆盖。
/// 业务配置（站点/规则/封禁等）全部在库里，这里只放进程级参数。
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct Config {
    /// 数据面监听（HTTP）
    pub listen: String,
    /// 数据面 TLS 监听；空串/缺省 = 关闭
    pub tls_listen: String,
    /// 管理面监听；**默认空 = 关闭**（#22 之后管理面全走控制台前缀，
    /// 独立端口只是本机排障的可选项，且只能绑环回）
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
    /// GeoIP 国家库（MMDB）路径；空 = 不做国家判定（unknown）
    #[serde(default)]
    pub geoip_db: String,
    /// GeoIP ASN 库（MMDB）路径；空 = 不做 ASN 判定（unknown）
    #[serde(default)]
    pub geoip_asn_db: String,
    /// 可选的异步补询数据源：含 `{ip}` 占位符的 HTTP(S) URL，返回 JSON。
    /// 留空 = 只查本地库（unknown 就放行，不联网）。
    #[serde(default)]
    pub geoip_lookup_url: String,
    /// ACME `directoryUrl` 是否允许指向内网/环回地址（默认 false，S-05）。
    /// 只有本地 staging / 内网 ACME 服务才需要打开；打开等于允许认证用户打内网。
    #[serde(default)]
    pub acme_allow_private_directory: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: "0.0.0.0:8080".into(),
            tls_listen: "0.0.0.0:8443".into(),
            admin_listen: String::new(),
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
            geoip_db: String::new(),
            geoip_asn_db: String::new(),
            geoip_lookup_url: String::new(),
            acme_allow_private_directory: false,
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
        if let Some(v) = var("RP_GEOIP_DB") {
            self.geoip_db = v;
        }
        if let Some(v) = var("RP_GEOIP_ASN_DB") {
            self.geoip_asn_db = v;
        }
        if let Some(v) = var("RP_GEOIP_LOOKUP_URL") {
            self.geoip_lookup_url = v;
        }
        if let Some(v) = var("RP_ACME_ALLOW_PRIVATE_DIRECTORY").and_then(|v| v.parse::<bool>().ok())
        {
            self.acme_allow_private_directory = v;
        }
    }

    pub fn listen_addr(&self) -> anyhow::Result<SocketAddr> {
        Ok(self.listen.parse()?)
    }

    /// 管理面地址；空 = 关闭（默认）。非环回地址直接拒绝启动：
    /// 管理面独立端口一旦对外，等于把管理 API 挂回公网（#22 的教训）。
    pub fn admin_addr(&self) -> anyhow::Result<Option<SocketAddr>> {
        if self.admin_listen.trim().is_empty() {
            return Ok(None);
        }
        let addr: SocketAddr = self.admin_listen.parse()?;
        if !addr.ip().is_loopback() {
            anyhow::bail!(
                "admin_listen 只允许绑环回地址（收到 {addr}）；管理面请走控制台前缀 /_console/"
            );
        }
        Ok(Some(addr))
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

/// 运行期参数快照（P1.1）：起点是 `rp.toml` / 环境变量，库里 `runtime_cfg` 覆盖它。
///
/// 放在 `ArcSwap` 里整块替换：设置页保存 → 校验 → 落库 → 换快照，下一次请求就按新值走；
/// 不做「部分字段已生效、部分还没生效」的中间态。
#[derive(Clone, Debug, PartialEq)]
pub struct RuntimeCfg {
    /// 证据层单条响应体最多采集多少字节（0 = 不采集）
    pub capture_max_bytes: usize,
    /// 响应缓存条目上限（按 Vary 变体计）
    pub cache_max_entries: usize,
    /// 单条响应体上限（缓存 / 边缘压缩都按它判断）
    pub cache_max_body_bytes: usize,
    /// 封禁闸门是否放行环回地址
    pub ban_allow_loopback: bool,
    /// 登录限速：窗口内最大失败次数 / 窗口秒数 / 首次锁定秒数 / 锁定上限秒数
    pub login_max_attempts: u32,
    pub login_window_secs: u64,
    pub login_lock_secs: u64,
    pub login_lock_max_secs: u64,
    /// Under Attack 模式：off | challenge | ratelimit
    pub under_attack: String,
    /// ratelimit 模式下每 IP 每秒补充的令牌数（突发为 3 倍）
    pub under_attack_rps: u32,
    /// 爬虫评分档位：空 UA / 扫描器 / 无头浏览器 / HTTP 客户端 / 爬虫 / 浏览器 / 未识别
    pub bot_score_empty: u32,
    pub bot_score_scanner: u32,
    pub bot_score_headless: u32,
    pub bot_score_client: u32,
    pub bot_score_crawler: u32,
    pub bot_score_browser: u32,
    pub bot_score_unknown: u32,
}

/// 字段上限：证据采集 1 MiB、单条响应体 16 MiB、缓存 65536 个变体，足够覆盖单机场景，
/// 也挡住「填一个 0 或天文数字把内存打爆」的手滑。
const MAX_CAPTURE_BYTES: u64 = 1024 * 1024;
const MAX_CACHE_ENTRIES: u64 = 65_536;
const MAX_BODY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_LOGIN_ATTEMPTS: u64 = 100;
const MAX_LOGIN_WINDOW: u64 = 86_400;
const MAX_LOCK_SECS: u64 = 86_400;
/// 爬虫评分档位上限：评分本身是 0–100，档位越界没有任何意义
const MAX_BOT_SCORE: u64 = 100;

// 编译期不变量：采集/缓存/登录限速/评分上限必须为正且量纲自洽。
// 防的是「把上限改成 0 让所有写入静默失效」和「缓存体上限小于单请求采集上限」这类
// 测试查不出来、用户立刻感觉到的退化。
const _: () = assert!(
    MAX_CAPTURE_BYTES > 0 && MAX_CAPTURE_BYTES <= MAX_BODY_BYTES,
    "单请求采集上限必须为正且不超过缓存体上限"
);
const _: () = assert!(
    MAX_CACHE_ENTRIES > 0
        && MAX_BODY_BYTES > 0
        && MAX_LOGIN_ATTEMPTS > 0
        && MAX_LOGIN_WINDOW > 0
        && MAX_LOCK_SECS > 0
        && MAX_BOT_SCORE == 100,
    "运行期上限必须为正，评分上限量纲必须是 0..=100"
);

impl RuntimeCfg {
    pub fn from_config(cfg: &Config) -> Self {
        let bot = crate::bot::ScoreConfig::default();
        Self {
            capture_max_bytes: cfg.capture_max_bytes,
            cache_max_entries: cfg.cache_max_entries,
            cache_max_body_bytes: cfg.cache_max_body_bytes,
            ban_allow_loopback: cfg.ban_allow_loopback,
            login_max_attempts: cfg.login_max_attempts,
            login_window_secs: cfg.login_window_secs,
            login_lock_secs: cfg.login_lock_secs,
            login_lock_max_secs: cfg.login_lock_max_secs,
            under_attack: "off".into(),
            under_attack_rps: 5,
            bot_score_empty: bot.empty as u32,
            bot_score_scanner: bot.scanner as u32,
            bot_score_headless: bot.headless as u32,
            bot_score_client: bot.client as u32,
            bot_score_crawler: bot.crawler as u32,
            bot_score_browser: bot.browser as u32,
            bot_score_unknown: bot.unknown as u32,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "captureMaxBytes": self.capture_max_bytes,
            "cacheMaxEntries": self.cache_max_entries,
            "cacheMaxBodyBytes": self.cache_max_body_bytes,
            "banAllowLoopback": self.ban_allow_loopback,
            "loginMaxAttempts": self.login_max_attempts,
            "loginWindowSecs": self.login_window_secs,
            "loginLockSecs": self.login_lock_secs,
            "loginLockMaxSecs": self.login_lock_max_secs,
            "underAttack": self.under_attack,
            "underAttackRps": self.under_attack_rps,
            "botScoreEmpty": self.bot_score_empty,
            "botScoreScanner": self.bot_score_scanner,
            "botScoreHeadless": self.bot_score_headless,
            "botScoreClient": self.bot_score_client,
            "botScoreCrawler": self.bot_score_crawler,
            "botScoreBrowser": self.bot_score_browser,
            "botScoreUnknown": self.bot_score_unknown,
        })
    }

    /// 合并一份部分更新。任何一个字段非法就整体拒绝：不做「一半生效」。
    pub fn merge_json(&self, patch: &Value) -> AppResult<Self> {
        let obj = patch
            .as_object()
            .ok_or_else(|| AppError::BadRequest("runtime 必须是 JSON 对象".into()))?;
        let mut next = self.clone();
        for (key, value) in obj {
            match key.as_str() {
                "captureMaxBytes" => {
                    next.capture_max_bytes = int_field(
                        "runtime.captureMaxBytes",
                        value,
                        0,
                        MAX_CAPTURE_BYTES,
                    )? as usize;
                }
                "cacheMaxEntries" => {
                    next.cache_max_entries =
                        int_field("runtime.cacheMaxEntries", value, 1, MAX_CACHE_ENTRIES)? as usize;
                }
                "cacheMaxBodyBytes" => {
                    next.cache_max_body_bytes =
                        int_field("runtime.cacheMaxBodyBytes", value, 1, MAX_BODY_BYTES)? as usize;
                }
                "banAllowLoopback" => {
                    next.ban_allow_loopback = value.as_bool().ok_or_else(|| {
                        AppError::invalid("runtime.banAllowLoopback", "invalid_value", "必须是布尔值")
                    })?;
                }
                "loginMaxAttempts" => {
                    next.login_max_attempts =
                        int_field("runtime.loginMaxAttempts", value, 1, MAX_LOGIN_ATTEMPTS)? as u32;
                }
                "loginWindowSecs" => {
                    next.login_window_secs =
                        int_field("runtime.loginWindowSecs", value, 5, MAX_LOGIN_WINDOW)?;
                }
                "loginLockSecs" => {
                    next.login_lock_secs =
                        int_field("runtime.loginLockSecs", value, 1, MAX_LOCK_SECS)?;
                }
                "loginLockMaxSecs" => {
                    next.login_lock_max_secs =
                        int_field("runtime.loginLockMaxSecs", value, 1, MAX_LOCK_SECS)?;
                }
                "underAttack" => {
                    let mode = value.as_str().ok_or_else(|| {
                        AppError::invalid("runtime.underAttack", "invalid_value", "必须是字符串")
                    })?;
                    if !matches!(mode, "off" | "challenge" | "ratelimit") {
                        return Err(AppError::invalid(
                            "runtime.underAttack",
                            "invalid_value",
                            "只能是 off / challenge / ratelimit",
                        ));
                    }
                    next.under_attack = mode.to_string();
                }
                "underAttackRps" => {
                    next.under_attack_rps =
                        int_field("runtime.underAttackRps", value, 1, 10_000)? as u32;
                }
                "botScoreEmpty" => {
                    next.bot_score_empty =
                        int_field("runtime.botScoreEmpty", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreScanner" => {
                    next.bot_score_scanner =
                        int_field("runtime.botScoreScanner", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreHeadless" => {
                    next.bot_score_headless =
                        int_field("runtime.botScoreHeadless", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreClient" => {
                    next.bot_score_client =
                        int_field("runtime.botScoreClient", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreCrawler" => {
                    next.bot_score_crawler =
                        int_field("runtime.botScoreCrawler", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreBrowser" => {
                    next.bot_score_browser =
                        int_field("runtime.botScoreBrowser", value, 0, MAX_BOT_SCORE)? as u32;
                }
                "botScoreUnknown" => {
                    next.bot_score_unknown =
                        int_field("runtime.botScoreUnknown", value, 0, MAX_BOT_SCORE)? as u32;
                }
                other => {
                    return Err(AppError::BadRequest(format!(
                        "未知运行参数 `{other}`：可用键：captureMaxBytes、cacheMaxEntries、cacheMaxBodyBytes、banAllowLoopback、loginMaxAttempts、loginWindowSecs、loginLockSecs、loginLockMaxSecs、underAttack、underAttackRps、botScoreEmpty、botScoreScanner、botScoreHeadless、botScoreClient、botScoreCrawler、botScoreBrowser、botScoreUnknown"
                    )))
                }
            }
        }
        next.validate()?;
        Ok(next)
    }

    /// 把库里读回的键值对合并到快照上；库里的旧值不认识/坏了就跳过并告警，
    /// 让升级/降级都不会因为一条脏设置起不来。
    pub fn apply_stored(&mut self, stored: &Map<String, Value>) {
        for (key, value) in stored {
            let one = Value::Object(Map::from_iter([(key.clone(), value.clone())]));
            match self.merge_json(&one) {
                Ok(next) => *self = next,
                Err(e) => tracing::warn!("忽略无效的运行期设置 {key}：{e}"),
            }
        }
    }

    fn validate(&self) -> AppResult<()> {
        if self.login_lock_max_secs < self.login_lock_secs {
            return Err(AppError::invalid(
                "runtime.loginLockMaxSecs",
                "invalid_value",
                "锁定上限不能小于首次锁定时长",
            ));
        }
        Ok(())
    }

    pub fn login_limits(&self) -> crate::ratelimit::Limits {
        crate::ratelimit::Limits {
            max_attempts: self.login_max_attempts.max(1),
            window: std::time::Duration::from_secs(self.login_window_secs.max(1)),
            lock_base: std::time::Duration::from_secs(self.login_lock_secs.max(1)),
            lock_max: std::time::Duration::from_secs(self.login_lock_max_secs.max(1)),
        }
    }

    /// 爬虫评分档位快照：数据面每次打分都从 runtime 取，保存即生效（#19）。
    pub fn bot_scores(&self) -> crate::bot::ScoreConfig {
        crate::bot::ScoreConfig {
            empty: self.bot_score_empty.min(MAX_BOT_SCORE as u32) as i32,
            scanner: self.bot_score_scanner.min(MAX_BOT_SCORE as u32) as i32,
            headless: self.bot_score_headless.min(MAX_BOT_SCORE as u32) as i32,
            client: self.bot_score_client.min(MAX_BOT_SCORE as u32) as i32,
            crawler: self.bot_score_crawler.min(MAX_BOT_SCORE as u32) as i32,
            browser: self.bot_score_browser.min(MAX_BOT_SCORE as u32) as i32,
            unknown: self.bot_score_unknown.min(MAX_BOT_SCORE as u32) as i32,
        }
    }
}

fn int_field(field: &'static str, value: &Value, min: u64, max: u64) -> AppResult<u64> {
    let n = value.as_u64().ok_or_else(|| {
        AppError::invalid(field, "invalid_value", format!("必须是 {min}~{max} 的整数"))
    })?;
    if !(min..=max).contains(&n) {
        return Err(AppError::invalid(
            field,
            "invalid_value",
            format!("必须是 {min}~{max} 的整数"),
        ));
    }
    Ok(n)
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

    #[test]
    fn admin_port_is_disabled_by_default_and_loopback_only() {
        let cfg = Config::default();
        assert_eq!(cfg.admin_listen, "", "管理面独立端口默认关闭");
        assert!(cfg.admin_addr().unwrap().is_none());

        // 显式打开只允许环回
        let ok = Config {
            admin_listen: "127.0.0.1:8081".into(),
            ..Config::default()
        };
        assert!(ok.admin_addr().is_ok());
        let bad = Config {
            admin_listen: "0.0.0.0:8081".into(),
            ..Config::default()
        };
        assert!(bad.admin_addr().is_err(), "非环回地址必须拒绝启动");
    }

    #[test]
    fn acme_directory_defaults_to_public_only() {
        let cfg = Config::default();
        assert!(
            !cfg.acme_allow_private_directory,
            "默认不允许 directoryUrl 指向内网（S-05）"
        );
    }

    #[test]
    fn bot_score_thresholds_are_runtime_configurable() {
        let rt = RuntimeCfg::from_config(&Config::default());
        assert_eq!(rt.bot_scores().crawler, 40);
        assert_eq!(rt.bot_scores().scanner, 95);

        // 改档位即生效（同一快照里只有这一个字段被改）
        let next = rt
            .merge_json(&json!({"botScoreCrawler": 90, "botScoreBrowser": 5}))
            .unwrap();
        assert_eq!(next.bot_scores().crawler, 90);
        assert_eq!(next.bot_scores().browser, 5);
        assert_eq!(next.bot_scores().scanner, 95);

        // 越界整体拒绝：不做「一半生效」
        assert!(rt.merge_json(&json!({"botScoreScanner": 101})).is_err());
        assert!(rt.merge_json(&json!({"botScoreScanner": -1})).is_err());
    }
}
