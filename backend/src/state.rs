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

use crate::attack::{Attack, BucketTable, ChallengeStore};
use crate::bans::BanTable;
use crate::cache::Cache;
use crate::config::{Config, RuntimeCfg};
use crate::error::AppResult;
use crate::models::Site;
use crate::rules::RuleSet;
use crate::tls::TlsStore;
use crate::traffic::TrafficEvent;
use crate::waf::WafSet;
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

    /// 按 Host 名称匹配，忽略 listen_port（回放时不知道原连接端口）。
    pub fn match_host_name(&self, host: &str) -> Option<&Site> {
        self.find_host(host, None)
    }

    /// 匹配顺序：精确 serverName → 通配 `*.x` → 兜底（server_names 为空）。
    pub fn match_host(&self, host: &str, port: u16) -> Option<&Site> {
        self.find_host(host, Some(port))
    }

    fn find_host(&self, host: &str, port: Option<u16>) -> Option<&Site> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let port_ok = |s: &Site| match port {
            None => true,
            Some(p) => s.listen_port.is_none() || s.listen_port == Some(p as i64),
        };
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

/// 全局运行状态：配置 + 数据库 + 热更新快照 + 缓存 + 流量通道。
pub struct AppState {
    pub cfg: Config,
    /// 证书私钥的静态加密密钥（data/keyring.key）
    pub keyring: Arc<crate::crypto::Keyring>,
    /// 运行期参数快照（P1.1）：采集上限 / 缓存容量 / 环回放行 / 登录限速，设置页热改
    pub runtime: ArcSwap<RuntimeCfg>,
    pub db: SqlitePool,
    pub sites: ArcSwap<SiteTable>,
    pub rules: ArcSwap<RuleSet>,
    pub waf: ArcSwap<WafSet>,
    /// Under Attack 快照（模式 + 白名单），设置页保存后整块替换
    pub attack: ArcSwap<Attack>,
    /// 已签发的挑战 nonce
    pub challenges: ChallengeStore,
    /// 每 IP 的限速令牌桶
    pub buckets: BucketTable,
    /// 内核态封禁同步器（nft feature；失败只降级）
    pub kernel_bans: crate::nft::KernelBans,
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
        // 库里的运行期设置优先于 rp.toml（rp.toml 只作为首次启动的默认值）。
        let mut runtime = RuntimeCfg::from_config(&cfg);
        match store::load_runtime_cfg(&db).await {
            Ok(saved) => runtime.apply_stored(&saved),
            Err(e) => tracing::warn!("读取运行期设置失败，按 rp.toml 启动：{e}"),
        }
        let cache = Cache::new(runtime.cache_max_entries);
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
        let login_limiter = crate::ratelimit::LoginLimiter::new(runtime.login_limits());
        let whitelist = store::list_attack_whitelist(&db).await.unwrap_or_else(|e| {
            tracing::warn!("读取 Under Attack 白名单失败：{e}");
            Vec::new()
        });
        let attack = Attack::compile(&runtime.under_attack, runtime.under_attack_rps, &whitelist);

        let keyring = Arc::new(crate::crypto::Keyring::load_or_create(&cfg.data_dir)?);
        if let Err(e) = store::encrypt_legacy_cert_keys(&db, &keyring).await {
            tracing::warn!("迁移历史证书私钥失败（继续以只读方式运行）：{e}");
        }
        let state = Arc::new(Self {
            cfg,
            keyring,
            runtime: ArcSwap::from_pointee(runtime),
            db,
            sites: ArcSwap::from_pointee(SiteTable::default()),
            rules: ArcSwap::from_pointee(RuleSet::default()),
            waf: ArcSwap::from_pointee(WafSet::default()),
            attack: ArcSwap::from_pointee(attack),
            challenges: ChallengeStore::default(),
            buckets: BucketTable::default(),
            kernel_bans: crate::nft::KernelBans::new(),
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
        // 用户态是权威；内核同步失败只降级 + 指标，不放行
        self.kernel_bans.sync(&bans, &self.metrics);
        Ok(())
    }

    /// 重新编译 Under Attack 快照（模式/速率取运行期参数，白名单读库）。
    pub async fn reload_attack(&self) -> AppResult<()> {
        let rt = self.rt();
        let whitelist = store::list_attack_whitelist(&self.db).await?;
        self.attack.store(Arc::new(Attack::compile(
            &rt.under_attack,
            rt.under_attack_rps,
            &whitelist,
        )));
        Ok(())
    }

    pub async fn reload_tls(&self) -> AppResult<()> {
        let pems = store::list_cert_pems(&self.db, &self.keyring).await?;
        self.tls.store(Arc::new(TlsStore::build(&pems)));
        Ok(())
    }

    /// 运行期参数的当前快照：数据面每次请求读一次，拿到的是同一个整块版本。
    pub fn rt(&self) -> Arc<RuntimeCfg> {
        self.runtime.load_full()
    }

    /// 换上新快照并同步副作用（缓存容量、登录阈值），整块替换、不出现中间态。
    pub fn set_runtime(&self, next: RuntimeCfg) {
        self.cache.set_max_entries(next.cache_max_entries);
        self.login_limiter.set_limits(next.login_limits());
        self.runtime.store(Arc::new(next));
    }

    pub fn uptime_secs(&self) -> i64 {
        self.started.elapsed().as_secs() as i64
    }
}

/// TLS 监听器注入的握手信息：每个连接协商出的协议版本。
/// HTTP 监听没有这个扩展，读不到就是空（表示明文）。
#[derive(Clone, Debug)]
pub struct TlsInfo {
    pub version: String,
}

/// 判断一个 IP 是否属于本机环回（环回永远不封禁）。
pub fn is_loopback(ip: IpAddr) -> bool {
    ip.is_loopback()
}

impl AppState {
    /// 请求是否应按 HTTPS 处理。
    ///
    /// TLS 监听器注入的标记最可信；只有来自 `trusted_proxies` 的对端，
    /// 才采信 `X-Forwarded-Proto: https`。
    pub fn request_is_https(
        &self,
        peer: IpAddr,
        headers: &axum::http::HeaderMap,
        tls: bool,
    ) -> bool {
        if tls {
            return true;
        }
        let trusted = self.trusted_proxies.iter().any(|n| n.contains(&peer));
        trusted
            && headers
                .get("x-forwarded-proto")
                .and_then(|v| v.to_str().ok())
                .map(|v| v.eq_ignore_ascii_case("https"))
                .unwrap_or(false)
    }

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
