//! Under Attack 模式：off / challenge / ratelimit 三态（设置页热切换）。
//!
//! challenge：没有 `rp_ua=ok` cookie 的请求返回 503 + 一段脚本，浏览器执行后带 cookie 重试；
//! ratelimit：按 IP 每分钟令牌桶，超限 429 + Retry-After。
//! 白名单（IP/CIDR）永远放行；管理面与静态资源不参与。

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Response, StatusCode};
use ipnet::IpNet;

use crate::bans::parse_net;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Off,
    Challenge,
    RateLimit,
}

impl Mode {
    pub fn parse(s: &str) -> Mode {
        match s {
            "challenge" => Mode::Challenge,
            "ratelimit" => Mode::RateLimit,
            _ => Mode::Off,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Challenge => "challenge",
            Mode::RateLimit => "ratelimit",
        }
    }
}

pub struct UnderAttack {
    mode: AtomicU8,
    whitelist: Mutex<Vec<IpNet>>,
    rate_per_min: Mutex<u32>,
    hits: Mutex<HashMap<IpAddr, (Instant, u32)>>,
}

impl Default for UnderAttack {
    fn default() -> Self {
        Self {
            mode: AtomicU8::new(0),
            whitelist: Mutex::new(Vec::new()),
            rate_per_min: Mutex::new(60),
            hits: Mutex::new(HashMap::new()),
        }
    }
}

const CHALLENGE_HTML: &str = "<!doctype html><meta charset=utf-8><title>checking</title><script>document.cookie='rp_ua=ok;path=/;max-age=3600';location.reload()</script>checking…";

impl UnderAttack {
    pub fn mode(&self) -> Mode {
        match self.mode.load(Ordering::Relaxed) {
            1 => Mode::Challenge,
            2 => Mode::RateLimit,
            _ => Mode::Off,
        }
    }

    pub fn set(&self, mode: Mode, whitelist: Vec<IpNet>, rate_per_min: u32) {
        self.mode.store(
            match mode {
                Mode::Off => 0,
                Mode::Challenge => 1,
                Mode::RateLimit => 2,
            },
            Ordering::Relaxed,
        );
        *self.whitelist.lock().unwrap_or_else(|e| e.into_inner()) = whitelist;
        *self.rate_per_min.lock().unwrap_or_else(|e| e.into_inner()) = rate_per_min.max(1);
    }

    pub fn rate_per_min(&self) -> u32 {
        *self.rate_per_min.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn whitelist_text(&self) -> String {
        self.whitelist
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(",")
    }

    fn exempt(&self, ip: IpAddr) -> bool {
        self.whitelist
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|n| n.contains(&ip))
    }

    /// 返回 Some(resp) 表示拦下；None 表示放行。
    pub fn gate(&self, ip: IpAddr, headers: &HeaderMap, path: &str) -> Option<Response<Body>> {
        let mode = self.mode();
        // 控制台与健康检查永远放行（否则开启后本机无法排障）
        let always_ok = path.starts_with("/_console") || path.starts_with("/health") || path.starts_with("/api/health");
        if mode == Mode::Off || self.exempt(ip) || always_ok {
            return None;
        }
        match mode {
            Mode::Challenge => {
                let ok = headers
                    .get(header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .map(|c| c.split(';').any(|p| p.trim() == "rp_ua=ok"))
                    .unwrap_or(false);
                if ok {
                    return None;
                }
                Some(
                    Response::builder()
                        .status(StatusCode::SERVICE_UNAVAILABLE)
                        .header(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"))
                        .header(header::RETRY_AFTER, HeaderValue::from_static("3"))
                        .body(Body::from(CHALLENGE_HTML))
                        .unwrap_or_else(|_| Response::new(Body::empty())),
                )
            }
            Mode::RateLimit => {
                let limit = self.rate_per_min();
                let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
                let entry = hits.entry(ip).or_insert((Instant::now(), 0));
                if entry.0.elapsed() > Duration::from_secs(60) {
                    *entry = (Instant::now(), 0);
                }
                entry.1 += 1;
                if entry.1 > limit {
                    let retry = 60u64.saturating_sub(entry.0.elapsed().as_secs()).max(1);
                    return Some(
                        Response::builder()
                            .status(StatusCode::TOO_MANY_REQUESTS)
                            .header(header::RETRY_AFTER, HeaderValue::from_str(&retry.to_string()).unwrap_or(HeaderValue::from_static("60")))
                            .header(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"))
                            .body(Body::from("under_attack: rate limited"))
                            .unwrap_or_else(|_| Response::new(Body::empty())),
                    );
                }
                None
            }
            Mode::Off => None,
        }
    }
}

pub fn parse_whitelist(raw: &str) -> Vec<IpNet> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(parse_net)
        .collect()
}
