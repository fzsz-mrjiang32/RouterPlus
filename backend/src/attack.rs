//! Under Attack（P3）：三种模式的数据面闸门。
//!
//! - `off`：直通，零开销（只比对一次字符串）；
//! - `challenge`：返回 503 + 校验页，页面 JS 写入 nonce cookie 后刷新；
//!   nonce 由本进程签发、绑定签发时的客户端 IP、2 分钟内可复用（同一张 cookie
//!   要能放行页面的多个子资源，S-01），没有 JS 的客户端拿不到；
//! - `ratelimit`：按 IP 的令牌桶（速率 = 设置里的 RPS，突发 3 倍），超限 429。
//!
//! 白名单（IP/CIDR 或路径前缀）永远先放行。闸门位置：封禁之后、站点匹配之前——
//! 被封的 IP 不会浪费挑战页，站点级规则也拿不到未通过校验的流量。

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{header, HeaderMap, Response, StatusCode};

use crate::state::AppState;

pub const CHALLENGE_COOKIE: &str = "rp_challenge";
/// nonce 有效期：窗口内可复用，安全性靠「短 TTL + 绑定 IP」收敛（S-01）
const CHALLENGE_TTL: Duration = Duration::from_secs(120);
/// nonce 表容量上限（S-11）：挑战模式下每个无 cookie 的请求都会签一张票，
/// 不设上限会随请求速率线性吃内存
const MAX_CHALLENGES: usize = 500_000;
/// 机会式清理的步长：每插入这么多张就顺带扫一次过期票（摊销 O(1) 级）
const CLEANUP_STRIDE: usize = 1024;
/// 限速令牌桶的空闲淘汰时间：攻击过后不会一直占着内存
const BUCKET_IDLE: Duration = Duration::from_secs(600);

// 编译期不变量：
// 1) nonce TTL 不能退回 600s 以上（S-01 窗口复用会把令牌强度削弱太久），
//    也不能短到几十秒以下（挑战页 JS 刷新 + 子资源根本来不及）；
// 2) 机会清理步长必须为正且小于容量上限，否则触顶清理/机会清理会退化。
const _: () = assert!(
    CHALLENGE_TTL.as_secs() >= 30 && CHALLENGE_TTL.as_secs() <= 600,
    "挑战 nonce TTL 必须落在 30..=600 秒"
);
const _: () = assert!(
    CLEANUP_STRIDE > 0 && CLEANUP_STRIDE < MAX_CHALLENGES,
    "CLEANUP_STRIDE 必须为正且小于 MAX_CHALLENGES"
);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Off,
    Challenge,
    Ratelimit,
}

impl Mode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "challenge" => Self::Challenge,
            "ratelimit" => Self::Ratelimit,
            _ => Self::Off,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Challenge => "challenge",
            Self::Ratelimit => "ratelimit",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Attack {
    pub mode: Mode,
    pub rps: u32,
    pub nets: Vec<ipnet::IpNet>,
    pub paths: Vec<String>,
}

impl Attack {
    pub fn compile(mode: &str, rps: u32, entries: &[(String, String)]) -> Self {
        let mut nets = Vec::new();
        let mut paths = Vec::new();
        for (kind, value) in entries {
            match kind.as_str() {
                "ip" => {
                    if let Some(net) = crate::bans::parse_net(value.trim()) {
                        nets.push(net);
                    }
                }
                "path" => {
                    let p = value.trim();
                    if p.starts_with('/') {
                        paths.push(p.to_string());
                    }
                }
                _ => {}
            }
        }
        Self {
            mode: Mode::parse(mode),
            rps: rps.max(1),
            nets,
            paths,
        }
    }

    /// 白名单优先：命中 IP/CIDR 或路径前缀的请求连挑战都不做。
    pub fn exempt(&self, ip: IpAddr, path: &str) -> bool {
        self.nets.iter().any(|n| n.contains(&ip))
            || self.paths.iter().any(|p| path.starts_with(p.as_str()))
    }
}

/// 一张已签发的挑战票：什么时候签的、签给谁。
#[derive(Clone, Copy, Debug)]
struct Ticket {
    issued_at: Instant,
    ip: IpAddr,
}

/// 已签发的挑战 nonce（内存，重启即失效；过期自动清理）。
#[derive(Debug)]
pub struct ChallengeStore {
    inner: Mutex<HashMap<String, Ticket>>,
    /// 容量上限：触顶时先清过期票，清完还满就不再落新票（不无限吃内存）
    max: usize,
}

impl Default for ChallengeStore {
    fn default() -> Self {
        Self::with_capacity(MAX_CHALLENGES)
    }
}

impl ChallengeStore {
    pub fn with_capacity(max: usize) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            max: max.max(1),
        }
    }

    /// 签发一张票，返回 nonce；`ip` 是签发时的客户端 IP，校验时必须一致。
    pub fn issue(&self, ip: IpAddr) -> String {
        self.issue_at(ip, Instant::now())
    }

    fn issue_at(&self, ip: IpAddr, now: Instant) -> String {
        let nonce = format!("{:032x}", rand::random::<u128>());
        if let Ok(mut guard) = self.inner.lock() {
            // 只在触顶时才全表清理（S-11）：否则每个请求都是一次 O(n) 扫描。
            if guard.len() >= self.max {
                guard.retain(|_, t| now.duration_since(t.issued_at) < CHALLENGE_TTL);
                if guard.len() >= self.max {
                    // 表满且全是未过期的票：本次签发的 nonce 不落表（该客户端会再看一次挑战页），
                    // 宁可让个别请求重试，也不让内存跟着请求速率涨。
                    tracing::debug!("挑战 nonce 表已满（{} 条）", guard.len());
                    return nonce;
                }
            }
            guard.insert(nonce.clone(), Ticket { issued_at: now, ip });
            if guard.len().is_multiple_of(CLEANUP_STRIDE) {
                guard.retain(|_, t| now.duration_since(t.issued_at) < CHALLENGE_TTL);
            }
        }
        nonce
    }

    /// 校验 nonce：**不消费**——同一张挑战 cookie 在窗口内要能放行页面的多个子资源
    /// （S-01：校验即消费会让防护模式自伤），但必须来自签发时的同一个 IP。
    pub fn verify(&self, nonce: &str, ip: IpAddr) -> bool {
        self.verify_at(nonce, ip, Instant::now())
    }

    fn verify_at(&self, nonce: &str, ip: IpAddr, now: Instant) -> bool {
        let Ok(guard) = self.inner.lock() else {
            return false;
        };
        guard
            .get(nonce)
            .is_some_and(|t| t.ip == ip && now.duration_since(t.issued_at) < CHALLENGE_TTL)
    }

    /// 定时清理入口（后台任务每 10 分钟调用一次）。
    pub fn prune(&self) {
        self.prune_at(Instant::now());
    }

    fn prune_at(&self, now: Instant) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.retain(|_, t| now.duration_since(t.issued_at) < CHALLENGE_TTL);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().map(|g| g.len()).unwrap_or(0)
    }

    #[cfg(test)]
    fn max(&self) -> usize {
        self.max
    }
}

#[derive(Debug)]
struct Bucket {
    tokens: f64,
    last: Instant,
}

/// 每 IP 的令牌桶：速率由设置决定，突发 = 3 倍速率（最少 3 个）。
#[derive(Debug, Default)]
pub struct BucketTable {
    inner: Mutex<HashMap<IpAddr, Bucket>>,
}

impl BucketTable {
    pub fn allow(&self, ip: IpAddr, rps: u32) -> bool {
        self.allow_at(ip, rps, Instant::now())
    }

    fn allow_at(&self, ip: IpAddr, rps: u32, now: Instant) -> bool {
        let rate = rps.max(1) as f64;
        let capacity = (rate * 3.0).max(3.0);
        let Ok(mut guard) = self.inner.lock() else {
            return true; // 锁中毒时宁可放行，也不把整站锁死
        };
        let entry = guard.entry(ip).or_insert(Bucket {
            tokens: capacity,
            last: now,
        });
        let elapsed = now.duration_since(entry.last).as_secs_f64();
        entry.tokens = (entry.tokens + elapsed * rate).min(capacity);
        entry.last = now;
        let allowed = if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            true
        } else {
            false
        };
        // 机会式清理：每新增约 256 个桶扫一次，淘汰 10 分钟没动静的 IP
        if guard.len().is_multiple_of(256) {
            guard.retain(|_, b| now.duration_since(b.last) < BUCKET_IDLE);
            tracing::debug!("限速令牌桶已清理，当前 {}", guard.len());
        }
        allowed
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().map(|g| g.len()).unwrap_or(0)
    }

    /// 定时清理入口（后台任务每 10 分钟调用一次）。
    pub fn prune(&self) {
        self.prune_at(Instant::now());
    }

    fn prune_at(&self, now: Instant) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.retain(|_, b| now.duration_since(b.last) < BUCKET_IDLE);
        }
    }
}

/// 返回 `Some(response)` 表示本次请求被闸门拦下。
pub fn gate(
    st: &Arc<AppState>,
    ip: IpAddr,
    path: &str,
    headers: &HeaderMap,
    secure: bool,
) -> Option<Response<Body>> {
    let attack = st.attack.load();
    if attack.mode == Mode::Off || attack.exempt(ip, path) {
        return None;
    }
    match attack.mode {
        Mode::Challenge => {
            if valid_challenge(st, headers, ip) {
                return None;
            }
            let nonce = st.challenges.issue(ip);
            Some(challenge_response(&nonce, secure))
        }
        Mode::Ratelimit => {
            if st.buckets.allow(ip, attack.rps) {
                None
            } else {
                Some(too_many_requests())
            }
        }
        Mode::Off => None,
    }
}

fn valid_challenge(st: &Arc<AppState>, headers: &HeaderMap, ip: IpAddr) -> bool {
    let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    cookie.split(';').any(|part| {
        part.trim()
            .strip_prefix(&format!("{CHALLENGE_COOKIE}="))
            .map(|v| st.challenges.verify(v, ip))
            .unwrap_or(false)
    })
}

fn challenge_response(nonce: &str, secure: bool) -> Response<Body> {
    // 页面只用系统色（Canvas / CanvasText），不引入第二套配色；
    // 校验逻辑放在内联脚本里：没有 JS 的客户端只能看到 noscript 提示。
    let page = format!(
        r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>安全检查</title>
<style>
html{{color-scheme:light dark}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;
font:14px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;
background:Canvas;color:CanvasText}}
.box{{max-width:360px;padding:28px 24px;border:1px solid color-mix(in srgb,CanvasText 14%,transparent);
border-radius:14px;text-align:center}}
h1{{font-size:16px;margin:0 0 8px}}
p{{margin:0;opacity:.7}}
</style></head>
<body><div class="box"><h1>正在校验浏览器</h1>
<p>请稍候，页面会自动刷新。</p>
<noscript><p>需要启用 JavaScript 才能继续访问。</p></noscript>
</div>
<script>
document.cookie = "{cookie}={nonce}; Path=/; Max-Age={ttl}; SameSite=Lax{secure}";
location.reload();
</script></body></html>"#,
        cookie = CHALLENGE_COOKIE,
        nonce = nonce,
        ttl = CHALLENGE_TTL.as_secs(),
        secure = if secure { "; Secure" } else { "" },
    );
    Response::builder()
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::RETRY_AFTER, "1")
        .body(Body::from(page))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn too_many_requests() -> Response<Body> {
    let body = serde_json::json!({ "error": "请求过于频繁，请稍后再试" }).to_string();
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::RETRY_AFTER, "1")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// 设置页写入前的校验：`ip:` 必须是合法 CIDR，`path:` 必须以 `/` 开头。
pub fn validate_whitelist(entries: &[String]) -> Result<Vec<(String, String)>, String> {
    if entries.len() > 200 {
        return Err("白名单最多 200 条".into());
    }
    let mut out = Vec::new();
    for raw in entries {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let Some((kind, value)) = raw.split_once(':') else {
            return Err(format!("`{raw}` 需要写成 ip:1.2.3.4 或 path:/assets"));
        };
        let (kind, value) = (kind.trim(), value.trim());
        match kind {
            "ip" => {
                if crate::bans::parse_net(value).is_none() {
                    return Err(format!("`{value}` 不是合法的 IP 或 CIDR"));
                }
            }
            "path" => {
                if !value.starts_with('/') {
                    return Err(format!("路径 `{value}` 必须以 / 开头"));
                }
            }
            other => return Err(format!("未知白名单类型 `{other}`：只支持 ip / path")),
        }
        out.push((kind.to_string(), value.to_string()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitelist_accepts_ip_and_path() {
        let entries = vec!["ip:10.0.0.0/8".into(), "path:/assets".into()];
        let list = validate_whitelist(&entries).unwrap();
        assert_eq!(list.len(), 2);
        let attack = Attack::compile("challenge", 5, &list);
        assert!(attack.exempt("10.1.2.3".parse().unwrap(), "/"));
        assert!(attack.exempt("1.1.1.1".parse().unwrap(), "/assets/app.js"));
        assert!(!attack.exempt("1.1.1.1".parse().unwrap(), "/login"));
    }

    #[test]
    fn whitelist_rejects_bad_entries() {
        assert!(validate_whitelist(&["10.0.0.1".into()]).is_err());
        assert!(validate_whitelist(&["ip:not-an-ip".into()]).is_err());
        assert!(validate_whitelist(&["path:assets".into()]).is_err());
        assert!(validate_whitelist(&["ua:something".into()]).is_err());
    }

    #[test]
    fn bucket_prunes_idle_ips_only() {
        let table = BucketTable::default();
        let now = Instant::now();
        let a: IpAddr = "203.0.113.1".parse().unwrap();
        let b: IpAddr = "203.0.113.2".parse().unwrap();
        assert!(table.allow_at(a, 10, now));
        let later = now + BUCKET_IDLE + Duration::from_secs(60);
        assert!(table.allow_at(b, 10, later - Duration::from_secs(30)));
        assert_eq!(table.len(), 2);
        table.prune_at(later);
        assert_eq!(table.len(), 1, "只保留最近活跃的 IP");
        assert!(table.allow_at(b, 10, later));
    }

    #[test]
    fn bucket_allows_burst_then_limits() {
        let table = BucketTable::default();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        // 速率 1/s，突发 3：前 3 个放行，第 4 个被限
        assert!(table.allow(ip, 1));
        assert!(table.allow(ip, 1));
        assert!(table.allow(ip, 1));
        assert!(!table.allow(ip, 1));
    }

    #[test]
    fn challenge_nonce_is_reusable_within_ttl() {
        let store = ChallengeStore::default();
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let other: IpAddr = "203.0.113.8".parse().unwrap();
        let nonce = store.issue(ip);
        assert!(store.verify(&nonce, ip), "第一次校验通过");
        assert!(
            store.verify(&nonce, ip),
            "同一张挑战 cookie 要能放行页面的多个子资源（S-01）"
        );
        assert!(store.verify(&nonce, ip), "窗口内第三次仍然通过");
        assert!(!store.verify(&nonce, other), "换了 IP 就不认");
        assert!(!store.verify("deadbeef", ip), "自己编的 nonce 不通过");
    }

    #[test]
    fn challenge_nonce_expires() {
        let store = ChallengeStore::default();
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let now = Instant::now();
        let nonce = store.issue_at(ip, now);
        assert!(!store.verify_at(&nonce, ip, now + CHALLENGE_TTL + Duration::from_secs(1)));
        let fresh = store.issue_at(ip, now);
        assert!(store.verify_at(&fresh, ip, now + Duration::from_secs(1)));
    }

    #[test]
    fn challenge_store_is_bounded() {
        let store = ChallengeStore::with_capacity(8);
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let now = Instant::now();
        for _ in 0..32 {
            store.issue_at(ip, now);
        }
        assert_eq!(store.len(), store.max(), "容量触顶后不再增长（S-11）");
        assert!(store.max() <= 8);

        // 过期票在触顶时被清掉，表重新可用
        let later = now + CHALLENGE_TTL + Duration::from_secs(1);
        let nonce = store.issue_at(ip, later);
        assert!(store.verify_at(&nonce, ip, later), "清掉过期票后新票能落表");
        assert!(store.len() <= store.max());
    }

    #[test]
    fn challenge_store_prunes_expired() {
        let store = ChallengeStore::default();
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let now = Instant::now();
        let nonce = store.issue_at(ip, now);
        assert_eq!(store.len(), 1);
        store.prune_at(now + CHALLENGE_TTL + Duration::from_secs(1));
        assert_eq!(store.len(), 0, "定时清理要能回收过期票");
        assert!(!store.verify_at(&nonce, ip, now + CHALLENGE_TTL + Duration::from_secs(1)));
    }
}
