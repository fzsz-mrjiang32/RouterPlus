use std::net::IpAddr;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Instant;

use arc_swap::ArcSwap;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use sqlx::SqlitePool;
use tokio::sync::mpsc;

use crate::bans::BanTable;
use crate::cache::Cache;
use crate::config::Config;
use crate::error::AppResult;
use crate::models::Site;
use crate::rules::RuleSet;
use crate::tls::TlsStore;
use crate::traffic::TrafficEvent;
use crate::waf::WafSet;
use crate::underattack;
use crate::ws::WsRegistry;
use crate::{store, tls};

pub type HttpClient = Client<HttpsConnector<HttpConnector>, axum::body::Body>;

/// 站点表：按 Host 精确 / 通配 / 兜底匹配。
#[derive(Clone, Debug, Default)]
pub struct SiteTable {
    sites: Vec<Site>,
}

impl SiteTable {
    pub fn compile(sites: &[Site]) -> Self {
        Self {
            sites: sites.iter().filter(|s| s.enabled).cloned().collect(),
        }
    }

    pub fn len(&self) -> usize {
        self.sites.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sites.is_empty()
    }

    /// 匹配顺序：精确 serverName → 通配 `*.x` → 兜底（server_names 为空）。
    pub fn match_host(&self, host: &str, port: u16) -> Option<&Site> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let port_ok = |s: &Site| s.listen_port.is_none() || s.listen_port == Some(port as i64);
        let has_name =
            |s: &Site, want: &str| s.server_names.iter().any(|n| n.eq_ignore_ascii_case(want));

        if let Some(s) = self.sites.iter().find(|s| port_ok(s) && has_name(s, &host)) {
            return Some(s);
        }
        if let Some((_, rest)) = host.split_once('.') {
            let wildcard = format!("*.{rest}");
            if let Some(s) = self
                .sites
                .iter()
                .find(|s| port_ok(s) && has_name(s, &wildcard))
            {
                return Some(s);
            }
        }
        self.sites
            .iter()
            .find(|s| port_ok(s) && s.server_names.is_empty())
    }
}

/// 可在设置页热改的运行参数（启动值来自 rp.toml，改完落库并在下次启动时优先）。
#[derive(Clone, Copy, Debug)]
pub struct RuntimeCfg {
    pub capture_max_bytes: usize,
    pub cache_max_entries: usize,
    pub cache_max_body_bytes: usize,
    pub ban_allow_loopback: bool,
    pub login_max_attempts: u32,
    pub login_window_secs: u64,
    pub login_lock_secs: u64,
    pub login_lock_max_secs: u64,
}

impl RuntimeCfg {
    pub fn from_config(cfg: &Config) -> Self {
        Self {
            capture_max_bytes: cfg.capture_max_bytes,
            cache_max_entries: cfg.cache_max_entries,
            cache_max_body_bytes: cfg.cache_max_body_bytes,
            ban_allow_loopback: cfg.ban_allow_loopback,
            login_max_attempts: cfg.login_max_attempts,
            login_window_secs: cfg.login_window_secs,
            login_lock_secs: cfg.login_lock_secs,
            login_lock_max_secs: cfg.login_lock_max_secs,
        }
    }
}

/// 全局运行状态：配置 + 数据库 + 热更新快照 + 缓存 + 流量通道。
pub struct AppState {
    pub cfg: Config,
    pub db: SqlitePool,
    pub sites: ArcSwap<SiteTable>,
    pub rules: ArcSwap<RuleSet>,
    pub waf: ArcSwap<WafSet>,
    pub bans: ArcSwap<BanTable>,
    pub tls: ArcSwap<TlsStore>,
    pub cache: Cache,
    pub traffic_tx: mpsc::Sender<TrafficEvent>,
    /// 流量明细采样率（f64 位模式存 AtomicU64，设置页可热改）
    pub sample_rate: Arc<AtomicU64>,
    /// 控制台挂载前缀（设置页可热改；数据面路由每次读取最新值）
    pub console_path: ArcSwap<String>,
    /// 管理面 Router 缓存：控制台前缀下的 /api|auth|health 别名直接分发到这里
    pub api_router: std::sync::OnceLock<axum::Router>,
    pub http: HttpClient,
    pub started: Instant,
    /// 登录失败限速（IP + 账号双维度）
    pub login_limiter: crate::ratelimit::LoginLimiter,
    /// 可信反代网段：只有来自这些地址的 X-Forwarded-For 才被采信
    pub trusted_proxies: Vec<ipnet::IpNet>,
    /// 进程内指标计数
    pub metrics: crate::metrics::Metrics,
    /// 进行中的 WebSocket 会话（内存；断开后折算成一条流量日志）
    pub ws: WsRegistry,
    /// 运行期可热改的参数（证据采集上限 / 缓存容量 / 环回放行 / 登录限速）
    pub runtime: ArcSwap<RuntimeCfg>,
    /// Under Attack 三态（设置页热切换）
    pub under_attack: Arc<underattack::UnderAttack>,
}

impl AppState {
    pub async fn new(
        cfg: Config,
        db: SqlitePool,
        traffic_tx: mpsc::Sender<TrafficEvent>,
    ) -> anyhow::Result<Arc<Self>> {
        // rustls 需要进程级 CryptoProvider（ring）；重复安装会被忽略
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        #[allow(deprecated)]
        let connector = hyper_rustls::HttpsConnectorBuilder::new()
            .with_webpki_roots()
            .https_or_http()
            .enable_http1()
            .build();
        let http = Client::builder(TokioExecutor::new()).build(connector);
        let cache = Cache::new(cfg.cache_max_entries);
        let mut runtime_cfg = RuntimeCfg::from_config(&cfg);
        // 库里存过的运行参数优先于 rp.toml（重启后仍然生效）
        let mut saved_ua = (underattack::Mode::Off, Vec::new(), 60u32);
        if let Some(serde_json::Value::Object(m)) = store::get_setting(&db, "all").await? {
            if let Some(v) = m.get("underAttack").and_then(|v| v.as_str()) {
                saved_ua.0 = underattack::Mode::parse(v);
            }
            if let Some(v) = m.get("underAttackWhitelist").and_then(|v| v.as_str()) {
                saved_ua.1 = underattack::parse_whitelist(v);
            }
            if let Some(n) = m.get("underAttackRatePerMin").and_then(|v| v.as_i64()) {
                saved_ua.2 = n.max(1) as u32;
            }
            let num = |k: &str| m.get(k).and_then(|v| v.as_i64());
            if let Some(n) = num("captureMaxBytes") { runtime_cfg.capture_max_bytes = n as usize; }
            if let Some(n) = num("cacheMaxEntries") { runtime_cfg.cache_max_entries = n.max(1) as usize; }
            if let Some(n) = num("cacheMaxBodyBytes") { runtime_cfg.cache_max_body_bytes = n as usize; }
            if let Some(v) = m.get("banAllowLoopback").and_then(|v| v.as_bool()) { runtime_cfg.ban_allow_loopback = v; }
            if let Some(n) = num("loginMaxAttempts") { runtime_cfg.login_max_attempts = n as u32; }
            if let Some(n) = num("loginWindowSecs") { runtime_cfg.login_window_secs = n as u64; }
            if let Some(n) = num("loginLockSecs") { runtime_cfg.login_lock_secs = n as u64; }
            if let Some(n) = num("loginLockMaxSecs") { runtime_cfg.login_lock_max_secs = n as u64; }
        }
        let sample_rate = Arc::new(AtomicU64::new(
            cfg.traffic_sample_rate.clamp(0.0, 1.0).to_bits(),
        ));
        // 库里的设置优先于 rp.toml，使控制台路径改一次永久生效。
        let saved_console = match store::get_setting(&db, "all").await? {
            Some(serde_json::Value::Object(map)) => map
                .get("consolePath")
                .and_then(|v| v.as_str())
                .and_then(|s| crate::config::validate_console_path(s).ok()),
            _ => None,
        };
        let console_path = saved_console
            .unwrap_or_else(|| crate::config::normalize_console_path(&cfg.console_path));

        let trusted_proxies = cfg
            .trusted_proxies
            .iter()
            .filter_map(|s| crate::bans::parse_net(s.trim()))
            .collect::<Vec<_>>();
        let login_limiter = crate::ratelimit::LoginLimiter::new(crate::ratelimit::Limits {
            max_attempts: cfg.login_max_attempts.max(1),
            window: std::time::Duration::from_secs(cfg.login_window_secs.max(1)),
            lock_base: std::time::Duration::from_secs(cfg.login_lock_secs.max(1)),
            lock_max: std::time::Duration::from_secs(cfg.login_lock_max_secs.max(1)),
        });

        let under_attack = underattack::UnderAttack::default();
        under_attack.set(saved_ua.0, saved_ua.1, saved_ua.2);
        let state = Arc::new(Self {
            cfg,
            db,
            sites: ArcSwap::from_pointee(SiteTable::default()),
            rules: ArcSwap::from_pointee(RuleSet::default()),
            waf: ArcSwap::from_pointee(WafSet::default()),
            bans: ArcSwap::from_pointee(BanTable::default()),
            tls: ArcSwap::from_pointee(TlsStore::default()),
            cache,
            traffic_tx,
            sample_rate,
            console_path: ArcSwap::from_pointee(console_path),
            api_router: std::sync::OnceLock::new(),
            http,
            started: Instant::now(),
            login_limiter,
            trusted_proxies,
            metrics: crate::metrics::Metrics::default(),
            ws: WsRegistry::default(),
            runtime: ArcSwap::from_pointee(runtime_cfg),
            under_attack: Arc::new(under_attack),
        });
        state.reload_all().await?;
        Ok(state)
    }

    pub async fn reload_all(&self) -> AppResult<()> {
        self.reload_sites().await?;
        self.reload_rules().await?;
        self.reload_waf().await?;
        self.reload_bans().await?;
        self.reload_tls().await?;
        Ok(())
    }

    pub async fn reload_sites(&self) -> AppResult<()> {
        let sites = store::list_sites(&self.db).await?;
        self.sites.store(Arc::new(SiteTable::compile(&sites)));
        Ok(())
    }

    pub async fn reload_rules(&self) -> AppResult<()> {
        let rules = store::list_rules(&self.db).await?;
        self.rules.store(Arc::new(RuleSet::compile(&rules)));
        Ok(())
    }

    pub async fn reload_waf(&self) -> AppResult<()> {
        let rules = store::list_waf_rules(&self.db).await?;
        self.waf.store(Arc::new(WafSet::compile(&rules)));
        Ok(())
    }

    pub async fn reload_bans(&self) -> AppResult<()> {
        let bans = store::list_active_bans(&self.db).await?;
        self.bans.store(Arc::new(BanTable::build(&bans)));
        Ok(())
    }

    pub async fn reload_tls(&self) -> AppResult<()> {
        let pems = store::list_cert_pems(&self.db).await?;
        self.tls.store(Arc::new(TlsStore::build(&pems)));
        Ok(())
    }

    pub fn uptime_secs(&self) -> i64 {
        self.started.elapsed().as_secs() as i64
    }
}

/// 判断一个 IP 是否属于本机环回（环回永远不封禁）。
pub fn is_loopback(ip: IpAddr) -> bool {
    ip.is_loopback()
}

impl AppState {
    /// 解析真实客户端 IP：
    /// - 对端不在 `trusted_proxies` 里 → 只信对端地址，`X-Forwarded-For` 一概不看；
    /// - 对端可信 → 从右往左取第一个不属于可信网段的地址（标准 XFF 链语义）。
    pub fn client_ip(&self, peer: IpAddr, headers: &axum::http::HeaderMap) -> IpAddr {
        if self.trusted_proxies.is_empty()
            || !self.trusted_proxies.iter().any(|n| n.contains(&peer))
        {
            return peer;
        }
        let Some(raw) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) else {
            return peer;
        };
        raw.split(',')
            .rev()
            .filter_map(|s| s.trim().parse::<IpAddr>().ok())
            .find(|ip| !self.trusted_proxies.iter().any(|n| n.contains(ip)))
            .unwrap_or(peer)
    }
}

/// 生成 rustls ServerConfig：SNI 解析器每次都从 `state.tls` 取最新快照，证书热更新即时生效。
pub fn tls_server_config(state: &Arc<AppState>) -> Arc<rustls::ServerConfig> {
    tls::server_config(Arc::new(tls::StateResolver {
        state: state.clone(),
    }))
}
