//! WAF 数据面判定（v2.0.0-a7，按档位迁移自 NestJS WafAccessService / BannedIpService）。
//!
//! 阿里把安全能力从 NestJS 前置层下沉到 Rust 数据面，避免「切到 engine 档位后 WAF 静默失效」。
//! 执行顺序对齐 NestJS proxy.middleware.ts（G.13 铁律）：
//!   ① 白名单 IP（IpMeta.whitelisted）豁免一切拦截
//!   ② WAF 访问规则白名单命中 → allow
//!   ③ 白名单「仅允许」模式：配了白名单但没命中 → block（私网豁免）
//!   ④ WAF 访问规则黑名单命中 → block
//!   ⑤ IP 封禁（BannedIp，含过期）→ block
//!
//! 判定全程 fail-open：规则解析失败/数据缺失一律放行，配置写坏不能断流。
//! 地域（geo）规则依赖 IP 归属库（网络服务），数据面不做属地查询——按 fail-open 放行，
//! 待控制面下发「IP→国家」预计算表后再启用（本版本 CIDR 类规则完整覆盖）。

use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;

/// 处置方式：drop=黑洞（444）/ status403=403（对齐 NestJS method 字段）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WafMethod {
    #[default]
    Drop,
    Status403,
}

/// IP 封禁条目（来自 BannedIp）：ip + 处置 + unix 秒过期（0=永不过期）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BannedIpEntry {
    pub ip: String,
    #[serde(default)]
    pub method: WafMethod,
    /// unix 秒；0 或缺失 = 永不过期
    #[serde(default)]
    pub expires_at: i64,
}

/// 白名单 IP（来自 IpMeta.whitelisted）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WhitelistIpEntry {
    pub ip: String,
}

/// CIDR 访问控制规则（来自 WafAccessRule kind=cidr）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessRuleEntry {
    /// whitelist | blacklist
    pub list: String,
    /// cidr 文本（如 10.0.0.0/8）
    pub pattern: String,
    #[serde(default)]
    pub method: WafMethod,
}

/// 控制面下发的完整 WAF 配置（整体替换，热生效）
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WafConfig {
    #[serde(default)]
    pub banned: Vec<BannedIpEntry>,
    #[serde(default)]
    pub whitelist: Vec<WhitelistIpEntry>,
    #[serde(default)]
    pub access_rules: Vec<AccessRuleEntry>,
    /// 白名单语义：only=仅允许（配了白名单未命中即拦）/ exempt=只豁免（默认 only，安全从严）
    #[serde(default = "default_whitelist_mode")]
    pub whitelist_mode: String,
}

fn default_whitelist_mode() -> String {
    "only".to_string()
}

/// 判定结果
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WafVerdict {
    Allow,
    /// 拦截（含处置方式）
    Block(WafMethod),
    /// 规则不适用（放行）
    None,
}

/// 编译后的单条 CIDR
#[derive(Debug, Clone)]
struct CompiledCidr {
    network: u128,
    mask: u128,
    family: u8, // 4 | 6
}

/// 编译后的 WAF 快照（ArcSwap 整体替换；读路径零分配、零查库）
#[derive(Debug, Default)]
pub struct WafSnapshot {
    /// 精确封禁 IP（规范化后）
    banned: Vec<(IpAddr, WafMethod, i64)>,
    /// 白名单 IP（精确）
    whitelist: Vec<IpAddr>,
    /// CIDR 白名单
    wl_cidrs: Vec<(CompiledCidr, WafMethod)>,
    /// CIDR 黑名单
    bl_cidrs: Vec<(CompiledCidr, WafMethod)>,
    whitelist_configured: bool,
    /// 白名单「仅允许」模式
    only_mode: bool,
}

impl WafSnapshot {
    /// 从配置编译快照；非法条目跳过（fail-open），不 panic。
    pub fn compile(cfg: WafConfig) -> Self {
        let now = unix_now();
        let mut snap = WafSnapshot {
            only_mode: cfg.whitelist_mode != "exempt",
            ..Default::default()
        };
        for b in cfg.banned {
            // 过期条目直接忽略
            if b.expires_at > 0 && b.expires_at <= now {
                continue;
            }
            if let Some(ip) = normalize_ip(&b.ip) {
                snap.banned.push((ip, b.method, b.expires_at));
            }
        }
        for w in cfg.whitelist {
            if let Some(ip) = normalize_ip(&w.ip) {
                snap.whitelist.push(ip);
            }
        }
        for r in cfg.access_rules {
            let list = r.list.to_lowercase();
            if list != "whitelist" && list != "blacklist" {
                continue;
            }
            if let Some(cidr) = parse_cidr(&r.pattern) {
                if list == "whitelist" {
                    snap.wl_cidrs.push((cidr, r.method));
                } else {
                    snap.bl_cidrs.push((cidr, r.method));
                }
            }
        }
        snap.whitelist_configured = !snap.whitelist.is_empty() || !snap.wl_cidrs.is_empty();
        snap
    }

    /// 纯判定：client_ip 来自可信内部头（NestJS 注入），geo 未知（本版本不参与）。
    pub fn evaluate(&self, client_ip: Option<&str>) -> WafVerdict {
        let ip = match client_ip.and_then(normalize_ip) {
            Some(ip) => ip,
            None => return WafVerdict::None, // 无 IP 不拦截（fail-open）
        };

        // ① 白名单 IP 精确豁免（IpMeta.whitelisted）
        if self.whitelist.iter().any(|w| ip_eq(*w, ip)) {
            return WafVerdict::Allow;
        }
        // ② CIDR 白名单命中 → allow
        if let Some((_, method)) = first_cidr_hit(ip, &self.wl_cidrs) {
            return override_allow(method, ip);
        }
        // ③ 白名单「仅允许」：配了白名单但没命中 → block（私网豁免）
        if self.whitelist_configured && self.only_mode && !is_private(ip) {
            return WafVerdict::Block(WafMethod::Drop);
        }
        // ④ CIDR 黑名单命中 → block
        if let Some((_, method)) = first_cidr_hit(ip, &self.bl_cidrs) {
            return WafVerdict::Block(*method);
        }
        // ⑤ IP 封禁
        for (bip, method, exp) in &self.banned {
            if ip_eq(*bip, ip) && (*exp == 0 || *exp > unix_now()) {
                return WafVerdict::Block(*method);
            }
        }
        WafVerdict::None
    }

    /// 是否有任何规则（供 IPC 上报/测试）
    pub fn is_empty(&self) -> bool {
        self.banned.is_empty()
            && self.whitelist.is_empty()
            && self.wl_cidrs.is_empty()
            && self.bl_cidrs.is_empty()
    }
}

/// 白名单 CIDR 命中时，NestJS 里白名单规则的 method 只是元数据（命中即 allow），
/// 这里统一 allow；保留函数以便未来对齐「白名单内仍按 method 处置」的变体。
fn override_allow(_method: &WafMethod, _ip: IpAddr) -> WafVerdict {
    WafVerdict::Allow
}

fn first_cidr_hit(ip: IpAddr, rules: &[(CompiledCidr, WafMethod)]) -> Option<&(CompiledCidr, WafMethod)> {
    rules.iter().find(|(c, _)| cidr_contains(c, ip))
}

fn cidr_contains(c: &CompiledCidr, ip: IpAddr) -> bool {
    let val = match (c.family, ip) {
        (4, IpAddr::V4(v)) => u32::from(v) as u128,
        (6, IpAddr::V6(v)) => u128::from(v),
        // ::ffff:x.x.x.x 归一为 v4 后参与 v4 规则匹配
        (4, IpAddr::V6(v)) => match v.to_ipv4_mapped() {
            Some(m) => u32::from(m) as u128,
            None => return false,
        },
        _ => return false,
    };
    (val & c.mask) == (c.network & c.mask)
}

/// 解析 CIDR：IPv4 用 /0..32，IPv6 用 /0..128；非法返回 None（fail-open）
fn parse_cidr(text: &str) -> Option<CompiledCidr> {
    let text = text.trim();
    let (ip_s, bits_s) = match text.split_once('/') {
        Some((a, b)) => (a.trim(), b.trim()),
        None => (text, ""),
    };
    let ip = normalize_ip(ip_s)?;
    match ip {
        IpAddr::V4(v) => {
            let bits: u8 = if bits_s.is_empty() {
                32
            } else {
                bits_s.parse().ok()?
            };
            if bits > 32 {
                return None;
            }
            let full = u32::MAX as u128;
            let mask = if bits == 0 {
                0
            } else {
                full << (32 - bits)
            };
            Some(CompiledCidr {
                network: u32::from(v) as u128,
                mask: mask & full,
                family: 4,
            })
        }
        IpAddr::V6(v) => {
            let bits: u8 = if bits_s.is_empty() {
                128
            } else {
                bits_s.parse().ok()?
            };
            if bits > 128 {
                return None;
            }
            let mask = if bits == 0 {
                0
            } else {
                u128::MAX << (128 - bits)
            };
            Some(CompiledCidr {
                network: u128::from(v),
                mask,
                family: 6,
            })
        }
    }
}

/// IP 规范化：去 ::ffff: 前缀（映射回 v4）、去空白；非法返回 None
fn normalize_ip(raw: &str) -> Option<IpAddr> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(v) = s.parse::<IpAddr>() {
        return match v {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).or(Some(IpAddr::V6(v6))),
            v4 => Some(v4),
        };
    }
    None
}

fn ip_eq(a: IpAddr, b: IpAddr) -> bool {
    match (a, b) {
        (IpAddr::V4(x), IpAddr::V4(y)) => x == y,
        (IpAddr::V6(x), IpAddr::V6(y)) => x == y,
        _ => false,
    }
}

/// 私网 / 回环 / ULA 判定（对齐 NestJS isPrivateIp：这些 IP 不受白名单「仅允许」拦截）
fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            o[0] == 10
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
                || o[0] == 127
                || (o[0] == 169 && o[1] == 254)
                || (o[0] == 0 && o[1] == 0 && o[2] == 0 && o[3] == 0)
        }
        IpAddr::V6(v) => {
            v.is_loopback() || v.is_unspecified() || matches!(v.segments()[0] & 0xfe00, 0xfc00 | 0xfd00)
        }
    }
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 对外暴露编译函数（EngineState 热更新用）
pub fn compile_waf(cfg: WafConfig) -> Arc<WafSnapshot> {
    Arc::new(WafSnapshot::compile(cfg))
}

// 让未使用的 import 不告警（Ipv4Addr/Ipv6Addr 在类型推导中可能不被直接引用）
#[allow(dead_code)]
fn _type_markers() -> (Ipv4Addr, Ipv6Addr) {
    (Ipv4Addr::LOCALHOST, Ipv6Addr::LOCALHOST)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(banned: &[&str], white: &[&str], rules: &[(&str, &str)]) -> WafSnapshot {
        WafSnapshot::compile(WafConfig {
            banned: banned
                .iter()
                .map(|ip| BannedIpEntry {
                    ip: (*ip).into(),
                    method: WafMethod::Drop,
                    expires_at: 0,
                })
                .collect(),
            whitelist: white
                .iter()
                .map(|ip| WhitelistIpEntry { ip: (*ip).into() })
                .collect(),
            access_rules: rules
                .iter()
                .map(|(list, pattern)| AccessRuleEntry {
                    list: (*list).into(),
                    pattern: (*pattern).into(),
                    method: WafMethod::Status403,
                })
                .collect(),
            whitelist_mode: "only".into(),
        })
    }

    #[test]
    fn exact_ban_blocks() {
        let s = snap(&["1.2.3.4"], &[], &[]);
        assert_eq!(s.evaluate(Some("1.2.3.4")), WafVerdict::Block(WafMethod::Drop));
        assert_eq!(s.evaluate(Some("1.2.3.5")), WafVerdict::None);
    }

    #[test]
    fn whitelist_ip_exempts_everything() {
        // 白名单 IP 即使被封也放行
        let s = snap(&["1.2.3.4"], &["1.2.3.4"], &[]);
        assert_eq!(s.evaluate(Some("1.2.3.4")), WafVerdict::Allow);
    }

    #[test]
    fn cidr_blacklist_honors_method() {
        let s = snap(&[], &[], &[("blacklist", "10.0.0.0/8")]);
        assert_eq!(s.evaluate(Some("10.1.2.3")), WafVerdict::Block(WafMethod::Status403));
        assert_eq!(s.evaluate(Some("11.1.2.3")), WafVerdict::None);
    }

    #[test]
    fn cidr_whitelist_only_mode_blocks_outsiders_but_not_private() {
        let s = snap(&[], &[], &[("whitelist", "203.0.113.0/24")]);
        assert_eq!(s.evaluate(Some("203.0.113.9")), WafVerdict::Allow);
        // 公网名单外 → block
        assert_eq!(s.evaluate(Some("8.8.8.8")), WafVerdict::Block(WafMethod::Drop));
        // 私网豁免（健康检查/回源）
        assert_eq!(s.evaluate(Some("10.0.0.5")), WafVerdict::None);
    }

    #[test]
    fn whitelist_precedes_blacklist_and_ban() {
        let s = snap(
            &["1.2.3.4"],
            &[],
            &[("whitelist", "1.2.0.0/16"), ("blacklist", "0.0.0.0/0")],
        );
        // CIDR 白名单命中 → allow，即使黑名单全量 + 精确封禁
        assert_eq!(s.evaluate(Some("1.2.3.4")), WafVerdict::Allow);
        // 名单外公网 → 白名单「仅允许」先命中（③），按 drop 拦截（早于黑名单）
        assert_eq!(s.evaluate(Some("8.8.8.8")), WafVerdict::Block(WafMethod::Drop));
    }

    #[test]
    fn exempt_mode_falls_through_to_blacklist() {
        // exempt 模式：白名单未命中不拦截，继续走黑名单（method 生效）
        let s = WafSnapshot::compile(WafConfig {
            banned: vec![],
            whitelist: vec![],
            access_rules: vec![
                AccessRuleEntry { list: "whitelist".into(), pattern: "1.2.0.0/16".into(), method: WafMethod::Drop },
                AccessRuleEntry { list: "blacklist".into(), pattern: "0.0.0.0/0".into(), method: WafMethod::Status403 },
            ],
            whitelist_mode: "exempt".into(),
        });
        assert_eq!(s.evaluate(Some("8.8.8.8")), WafVerdict::Block(WafMethod::Status403));
    }

    #[test]
    fn mapped_ipv4_and_ipv6_cidrs() {
        let s = snap(&[], &[], &[("blacklist", "192.168.0.0/16")]);
        assert_eq!(s.evaluate(Some("::ffff:192.168.1.7")), WafVerdict::Block(WafMethod::Status403));
        let s6 = snap(&[], &[], &[("blacklist", "2001:db8::/32")]);
        assert_eq!(s6.evaluate(Some("2001:db8::1")), WafVerdict::Block(WafMethod::Status403));
    }

    #[test]
    fn invalid_input_fails_open() {
        assert_eq!(snap(&[], &[], &[]).evaluate(None), WafVerdict::None);
        assert_eq!(snap(&[], &[], &[("blacklist", "not-a-cidr")]).evaluate(Some("8.8.8.8")), WafVerdict::None);
    }

    #[test]
    fn expired_ban_ignored() {
        let s = WafSnapshot::compile(WafConfig {
            banned: vec![BannedIpEntry {
                ip: "9.9.9.9".into(),
                method: WafMethod::Drop,
                expires_at: 1, // 1970，已过期
            }],
            ..Default::default()
        });
        assert_eq!(s.evaluate(Some("9.9.9.9")), WafVerdict::None);
    }
}
