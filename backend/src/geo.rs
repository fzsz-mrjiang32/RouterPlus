//! GeoIP（ADR 0004 第 4 步）：本地 MMDB 查询 + 内存缓存 + `geo_cache` 落库。
//!
//! 约定：
//! - 只查本地库（`geoip_db` / `geoip_asn_db` 指向的 MMDB），查不到就是 `unknown`；
//!   unknown 一律放行，地理条件不命中，绝不因为「没数据」拦人。
//! - 环回与私网地址不做地理判定（控制台、探活、内网调用都落在这里）。
//! - 命中结果先进内存表（TTL 7 天），再异步写 `geo_cache`，重启后从库里热起来；
//!   `unknown` 不写库，避免把「暂时查不到」固化成事实。

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use maxminddb::Reader;
use sqlx::SqlitePool;

/// 结果缓存有效期：与 `geo_cache` 的清理窗口一致。
pub const CACHE_TTL_SECS: i64 = 7 * 24 * 3600;

/// 同时在途的补询上限：超过就放弃这一次（请求照常放行），绝不让补询拖垮数据面。
pub const MAX_INFLIGHT: usize = 32;

/// 补询超时：短超时，失败就当 unknown。
pub const REMOTE_TIMEOUT: Duration = Duration::from_secs(3);

/// 随包分发的默认库（`backend/geo/`）：配置留空时依次找「可执行文件同级 geo/」与「当前目录 geo/」。
pub fn bundled_path(file: &str) -> Option<String> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("geo").join(file));
        }
    }
    candidates.push(std::path::PathBuf::from("geo").join(file));
    candidates.push(std::path::PathBuf::from("backend/geo").join(file));
    candidates
        .into_iter()
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().to_string())
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GeoInfo {
    /// ISO-3166 alpha-2；空 = unknown
    pub country: String,
    /// 自治系统号；0 = unknown
    pub asn: i64,
    pub asn_org: String,
}

impl GeoInfo {
    pub fn is_empty(&self) -> bool {
        self.country.is_empty() && self.asn == 0
    }
}

#[derive(serde::Deserialize)]
struct CountryRecord {
    #[serde(default)]
    country: Option<CountryEntry>,
    #[serde(default)]
    registered_country: Option<CountryEntry>,
}

#[derive(serde::Deserialize)]
struct CountryEntry {
    #[serde(default)]
    iso_code: Option<String>,
}

#[derive(serde::Deserialize)]
struct AsnRecord {
    #[serde(default)]
    autonomous_system_number: Option<u32>,
    #[serde(default)]
    autonomous_system_organization: Option<String>,
}

/// 解析器：两个可选 MMDB + 一张内存缓存。库缺失只降级（全部 unknown），不影响启动。
pub struct GeoResolver {
    country_db: Option<Reader<Vec<u8>>>,
    asn_db: Option<Reader<Vec<u8>>>,
    cache: Mutex<HashMap<IpAddr, (GeoInfo, i64)>>,
    /// 正在异步补询的 IP：去重 + 并发上限，避免攻击下把补询变成放大器
    inflight: Mutex<HashSet<IpAddr>>,
}

impl Default for GeoResolver {
    fn default() -> Self {
        Self {
            country_db: None,
            asn_db: None,
            cache: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashSet::new()),
        }
    }
}

impl GeoResolver {
    /// 打开配置里指定的 MMDB；路径为空或文件打不开都只记一条告警。
    pub fn load(country_path: &str, asn_path: &str) -> Self {
        let open = |path: &str, what: &str| -> Option<Reader<Vec<u8>>> {
            let path = path.trim();
            if path.is_empty() {
                return None;
            }
            if !Path::new(path).exists() {
                tracing::warn!("{what} 库 {path} 不存在：地理条件按 unknown 处理");
                return None;
            }
            match Reader::open_readfile(path) {
                Ok(r) => Some(r),
                Err(e) => {
                    tracing::warn!("{what} 库 {path} 打不开：{e}（地理条件按 unknown 处理）");
                    None
                }
            }
        };
        Self {
            country_db: open(country_path, "GeoIP 国家"),
            asn_db: open(asn_path, "GeoIP ASN"),
            cache: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashSet::new()),
        }
    }

    pub fn has_database(&self) -> bool {
        self.country_db.is_some() || self.asn_db.is_some()
    }

    /// 把库里已有的缓存灌进内存（启动时调用）。
    pub fn warm(&self, rows: Vec<(String, GeoInfo, i64)>) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        for (ip, info, updated_at) in rows {
            if let Ok(ip) = ip.parse::<IpAddr>() {
                cache.insert(ip, (info, updated_at));
            }
        }
    }

    /// 纯内存查询：不碰数据库，命中即返回，未命中现查 MMDB。
    ///
    /// 返回 `(结果, 是否本次新查到)`：`None` 表示 unknown（不拦截）。
    /// 只有「新查到」才值得落库——缓存命中再写一遍纯属放大写压力。
    pub fn lookup(&self, ip: IpAddr, now: i64) -> (Option<GeoInfo>, bool) {
        if skip(ip) {
            return (None, false);
        }
        if let Ok(cache) = self.cache.lock() {
            if let Some((info, at)) = cache.get(&ip) {
                if now - at <= CACHE_TTL_SECS {
                    return (Some(info.clone()), false);
                }
            }
        }
        let Some(info) = self.query(ip) else {
            return (None, false);
        };
        if info.is_empty() {
            return (None, false);
        }
        if let Ok(mut cache) = self.cache.lock() {
            cache.insert(ip, (info.clone(), now));
        }
        (Some(info), true)
    }

    /// 认领一次异步补询：同一个 IP 已经在查、或并发已到上限时返回 false。
    pub fn begin_remote(&self, ip: IpAddr) -> bool {
        let mut inflight = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
        if inflight.len() >= MAX_INFLIGHT || inflight.contains(&ip) {
            return false;
        }
        inflight.insert(ip);
        true
    }

    /// 结束补询：释放名额；查到了就写进内存缓存，下一次请求立刻能用。
    pub fn finish_remote(&self, ip: IpAddr, info: Option<GeoInfo>, now: i64) {
        {
            let mut inflight = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            inflight.remove(&ip);
        }
        if let Some(info) = info {
            if !info.is_empty() {
                let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
                cache.insert(ip, (info, now));
            }
        }
    }

    pub fn inflight(&self) -> usize {
        self.inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    fn query(&self, ip: IpAddr) -> Option<GeoInfo> {
        let mut info = GeoInfo::default();
        if let Some(db) = &self.country_db {
            if let Ok(rec) = db.lookup::<CountryRecord>(ip) {
                let iso = rec
                    .country
                    .and_then(|c| c.iso_code)
                    .or_else(|| rec.registered_country.and_then(|c| c.iso_code));
                if let Some(iso) = iso {
                    info.country = iso.to_ascii_uppercase();
                }
            }
        }
        if let Some(db) = &self.asn_db {
            if let Ok(rec) = db.lookup::<AsnRecord>(ip) {
                if let Some(n) = rec.autonomous_system_number {
                    info.asn = n as i64;
                }
                if let Some(org) = rec.autonomous_system_organization {
                    info.asn_org = org;
                }
            }
        }
        if info.is_empty() {
            None
        } else {
            Some(info)
        }
    }
}

/// 补询返回体：只认这几个字段，其余一律忽略（不同数据源的字段名都覆盖到）。
#[derive(serde::Deserialize)]
struct RemoteRecord {
    #[serde(default)]
    country: Option<String>,
    #[serde(default)]
    country_code: Option<String>,
    #[serde(default, rename = "countryCode")]
    country_code_camel: Option<String>,
    #[serde(default)]
    asn: Option<i64>,
    #[serde(default)]
    asn_org: Option<String>,
    #[serde(default)]
    org: Option<String>,
}

impl RemoteRecord {
    fn into_info(self) -> Option<GeoInfo> {
        let country = self
            .country
            .or(self.country_code)
            .or(self.country_code_camel)
            .map(|c| c.trim().to_ascii_uppercase())
            .filter(|c| c.len() == 2 && c.chars().all(|ch| ch.is_ascii_alphabetic()));
        let info = GeoInfo {
            country: country.unwrap_or_default(),
            asn: self.asn.unwrap_or(0),
            asn_org: self.asn_org.or(self.org).unwrap_or_default(),
        };
        (!info.is_empty()).then_some(info)
    }
}

/// 异步补询一次：超时/非 2xx/解析失败都返回 `None`（调用方按 unknown 处理）。
///
/// 这个函数**永远不应该被数据面 await**：只在 spawn 出去的任务里跑。
pub async fn fetch_remote(
    http: &crate::state::HttpClient,
    url_template: &str,
    ip: IpAddr,
) -> Option<GeoInfo> {
    let url = url_template.replace("{ip}", &ip.to_string());
    let req = axum::http::Request::builder()
        .method(axum::http::Method::GET)
        .uri(&url)
        .header(axum::http::header::ACCEPT, "application/json")
        .body(axum::body::Body::empty())
        .ok()?;
    let resp = tokio::time::timeout(REMOTE_TIMEOUT, http.request(req))
        .await
        .ok()?
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = axum::body::Body::new(resp.into_body());
    let bytes = tokio::time::timeout(REMOTE_TIMEOUT, axum::body::to_bytes(body, 64 * 1024))
        .await
        .ok()?
        .ok()?;
    serde_json::from_slice::<RemoteRecord>(&bytes)
        .ok()
        .and_then(RemoteRecord::into_info)
}

/// 环回 / 私网 / 链路本地 / 未指定地址不做地理判定。
pub fn skip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000
            // 100.64/10 CGNAT
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // 链路本地
        }
    }
}

/// 正在落库的任务数：数据面的写库绝不能把连接池占满（否则控制面会跟着一起挂）。
static PERSISTING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 最多同时落库这么多个：超了就跳过这一次（内存缓存已经生效，只是这次不落盘）。
pub const MAX_PERSISTING: usize = 4;

// 编译期不变量：GeoIP 缓存 TTL、补询并发/超时与落库并发上限必须为正，
// 且落库并发不能超过异步补询在途上限，否则写库任务可能反过来压住连接池。
const _: () = assert!(
    CACHE_TTL_SECS > 0
        && MAX_INFLIGHT > 0
        && MAX_PERSISTING > 0
        && REMOTE_TIMEOUT.as_secs() > 0
        && MAX_PERSISTING <= MAX_INFLIGHT,
    "GeoIP 常量必须为正且落库并发不超过在途上限"
);

/// 异步把**本次新查到**的结果写回 `geo_cache`（失败只记日志，不影响数据面）。
///
/// 只在 `lookup` 报告「新查到」时调用；缓存命中不再写库。
pub fn persist(pool: &SqlitePool, ip: IpAddr, info: &GeoInfo) {
    use std::sync::atomic::Ordering;
    if PERSISTING.load(Ordering::Relaxed) >= MAX_PERSISTING {
        tracing::debug!("geo_cache 落库并发已到上限，跳过 {ip}");
        return;
    }
    PERSISTING.fetch_add(1, Ordering::Relaxed);
    let pool = pool.clone();
    let ip = ip.to_string();
    let info = info.clone();
    tokio::spawn(async move {
        if let Err(e) = crate::store::upsert_geo_cache(&pool, &ip, &info).await {
            tracing::debug!("写 geo_cache 失败：{e}");
        }
        PERSISTING.fetch_sub(1, Ordering::Relaxed);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_and_private_are_skipped() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "169.254.1.1",
            "100.64.0.1",
            "::1",
            "fe80::1",
            "fd00::1",
        ] {
            assert!(skip(ip.parse().unwrap()), "{ip} 不应做地理判定");
        }
        assert!(!skip("203.0.113.9".parse().unwrap()));
        assert!(!skip("2606:4700::1111".parse().unwrap()));
    }

    #[test]
    fn remote_records_are_normalized_and_rejected_when_malformed() {
        let ok: RemoteRecord =
            serde_json::from_str(r#"{"country_code":"cn","asn":4134,"org":"Chinanet"}"#).unwrap();
        let info = ok.into_info().unwrap();
        assert_eq!(info.country, "CN");
        assert_eq!(info.asn, 4134);
        assert_eq!(info.asn_org, "Chinanet");

        // 国家码不是两位字母 → 整个结果当作 unknown，不写入缓存
        let bad: RemoteRecord = serde_json::from_str(r#"{"country":"China"}"#).unwrap();
        assert!(bad.into_info().is_none());
        let empty: RemoteRecord = serde_json::from_str(r#"{}"#).unwrap();
        assert!(empty.into_info().is_none());
    }

    #[test]
    fn inflight_guard_dedupes_and_caps() {
        let geo = GeoResolver::default();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        assert!(geo.begin_remote(ip), "第一次认领应成功");
        assert!(!geo.begin_remote(ip), "同一个 IP 不应重复补询");
        assert_eq!(geo.inflight(), 1);

        for i in 0..MAX_INFLIGHT {
            let other: IpAddr = format!("198.51.100.{i}").parse().unwrap();
            let _ = geo.begin_remote(other);
        }
        assert!(
            !geo.begin_remote("192.0.2.7".parse().unwrap()),
            "并发到上限后应放弃"
        );

        geo.finish_remote(ip, None, 0);
        assert_eq!(geo.inflight(), MAX_INFLIGHT - 1);
    }

    #[test]
    fn remote_hits_land_in_the_memory_cache() {
        let geo = GeoResolver::default();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        assert!(geo.begin_remote(ip));
        let info = GeoInfo {
            country: "CN".into(),
            asn: 4134,
            asn_org: String::new(),
        };
        geo.finish_remote(ip, Some(info.clone()), 100);
        assert_eq!(geo.lookup(ip, 100).0.unwrap().country, "CN");
        assert_eq!(geo.inflight(), 0);
    }

    #[test]
    fn only_first_lookup_is_fresh() {
        // 直接灌一条缓存：命中时不应再算「新查到」（否则每个请求都会落库一次）
        let geo = GeoResolver::default();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        geo.warm(vec![(
            ip.to_string(),
            GeoInfo {
                country: "CN".into(),
                asn: 4134,
                asn_org: String::new(),
            },
            100,
        )]);
        let (info, fresh) = geo.lookup(ip, 100);
        assert_eq!(info.unwrap().country, "CN");
        assert!(!fresh, "缓存命中不算新查到，不应落库");
    }

    #[test]
    fn missing_database_yields_unknown() {
        let geo = GeoResolver::load("", "");
        assert!(!geo.has_database());
        assert!(geo.lookup("203.0.113.9".parse().unwrap(), 0).0.is_none());
    }
}
