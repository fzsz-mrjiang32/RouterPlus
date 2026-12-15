use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// 归一化后的 IP 键：IPv4 用 u32，IPv6 用 u128。
/// IPv4-mapped IPv6（::ffff:1.2.3.4）统一折叠成 V4，避免同一地址两种写法绕过封禁。
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub enum IpKey {
    V4(u32),
    V6(u128),
}

impl IpKey {
    pub fn from_addr(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v) => IpKey::V4(u32::from(v)),
            IpAddr::V6(v) => match v.to_ipv4_mapped() {
                Some(v4) => IpKey::V4(u32::from(v4)),
                None => IpKey::V6(u128::from(v)),
            },
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        s.trim().parse::<IpAddr>().ok().map(Self::from_addr)
    }

    pub fn is_v6(&self) -> bool {
        matches!(self, IpKey::V6(_))
    }

    pub fn bits(&self) -> u8 {
        match self {
            IpKey::V4(_) => 32,
            IpKey::V6(_) => 128,
        }
    }

    pub fn raw(&self) -> u128 {
        match self {
            IpKey::V4(v) => *v as u128,
            IpKey::V6(v) => *v,
        }
    }
}

/// 归一化 IP 文本：去 ::ffff: 前缀
pub fn normalize_ip_str(s: &str) -> Option<String> {
    let ip: IpAddr = s.trim().parse().ok()?;
    Some(normalize_ip(ip).to_string())
}

pub fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v) => match v.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v),
        },
        v => v,
    }
}

/// 一个 CIDR 或单 IP 或连续区间（start..=end）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    pub start: u128,
    pub end: u128,
    pub v6: bool,
    /// 原始前缀长度（区间形态下等于覆盖该区间的最小前缀，仅用于展示/拆分）
    pub prefix: u8,
}

impl Cidr {
    pub fn single(ip: IpAddr) -> Self {
        match IpKey::from_addr(ip) {
            IpKey::V4(v) => Cidr { start: v as u128, end: v as u128, v6: false, prefix: 32 },
            IpKey::V6(v) => Cidr { start: v, end: v, v6: true, prefix: 128 },
        }
    }

    pub fn from_range(a: IpKey, b: IpKey) -> Result<Self, String> {
        match (a, b) {
            (IpKey::V4(x), IpKey::V4(y)) => {
                if x > y {
                    return Err("区间起点大于终点".into());
                }
                Ok(Cidr { start: x as u128, end: y as u128, v6: false, prefix: 32 })
            }
            (IpKey::V6(x), IpKey::V6(y)) => {
                if x > y {
                    return Err("区间起点大于终点".into());
                }
                Ok(Cidr { start: x, end: y, v6: true, prefix: 128 })
            }
            _ => Err("区间两端协议族不一致".into()),
        }
    }

    pub fn is_single(&self) -> bool {
        self.start == self.end
    }

    /// 文本形态：单 IP 直接输出 IP，否则输出 CIDR
    pub fn to_text(&self) -> String {
        if self.is_single() {
            return self.ip_text(self.start);
        }
        let host_bits = self.host_bits_for_range();
        format!("{}/{}", self.ip_text(self.start), self.v6_bits() - host_bits)
    }

    fn v6_bits(&self) -> u8 {
        if self.v6 {
            128
        } else {
            32
        }
    }

    /// 覆盖 [start, end] 所需的主机位数：等于 start^end 最高位之后的位数
    fn host_bits_for_range(&self) -> u8 {
        let diff = self.start ^ self.end;
        if diff == 0 {
            return 0;
        }
        let lead = diff.leading_zeros() as u8;
        128u8.saturating_sub(lead)
    }

    fn ip_text(&self, v: u128) -> String {
        if self.v6 {
            Ipv6Addr::from(v).to_string()
        } else {
            Ipv4Addr::from(v as u32).to_string()
        }
    }

    /// 拆成若干严格对齐的标准 CIDR（用于内核态集合写入：nft interval 集合更友好）
    pub fn to_cidrs(&self) -> Vec<Cidr> {
        let bits = self.v6_bits();
        let max = if self.v6 { u128::MAX } else { u32::MAX as u128 };
        let mut out = Vec::new();
        let mut cur = self.start;
        loop {
            // 当前地址按对齐要求能覆盖的最大块
            let mut size_bits = 0u8;
            while size_bits < bits {
                let next_bits = size_bits + 1;
                let block = 1u128 << next_bits;
                // 对齐检查 + 不越过 end + 不溢出
                if cur % block != 0 {
                    break;
                }
                if cur.checked_add(block - 1).map(|x| x > self.end || x > max).unwrap_or(true) {
                    break;
                }
                size_bits = next_bits;
            }
            let block = 1u128 << size_bits;
            out.push(Cidr {
                start: cur,
                end: cur + block - 1,
                v6: self.v6,
                prefix: bits - size_bits,
            });
            match cur.checked_add(block) {
                Some(next) if next <= self.end => cur = next,
                _ => break,
            }
        }
        out
    }
}

/// 解析封禁目标：`1.2.3.4`、`1.2.3.0/24`、`1.2.3.10-1.2.3.50`、IPv6 同理。
pub fn parse_target(input: &str) -> Result<Cidr, String> {
    let s = input.trim();
    if s.is_empty() {
        return Err("目标为空".into());
    }
    if let Some((addr_part, prefix_part)) = s.split_once('/') {
        let ip: IpAddr = addr_part
            .trim()
            .parse()
            .map_err(|_| format!("非法 IP：{addr_part}"))?;
        let key = IpKey::from_addr(ip);
        let bits = key.bits();
        let prefix: u8 = prefix_part
            .trim()
            .parse()
            .map_err(|_| format!("非法前缀：{prefix_part}"))?;
        if prefix > bits {
            return Err(format!("前缀长度超出范围：/{prefix}"));
        }
        let host_bits = bits - prefix;
        let raw = key.raw();
        let mask = if host_bits == 0 {
            if bits == 128 { u128::MAX } else { u32::MAX as u128 }
        } else if host_bits >= 128 {
            0
        } else {
            !((1u128 << host_bits) - 1)
        };
        let start = raw & mask;
        let end = start | (if host_bits == 0 { 0 } else { (1u128 << host_bits) - 1 });
        return Ok(Cidr { start, end, v6: key.is_v6(), prefix });
    }
    if let Some((a, b)) = s.split_once('-') {
        let ka = IpKey::parse(a).ok_or_else(|| format!("非法 IP：{a}"))?;
        let kb = IpKey::parse(b).ok_or_else(|| format!("非法 IP：{b}"))?;
        return Cidr::from_range(ka, kb);
    }
    let ip: IpAddr = s.parse().map_err(|_| format!("非法 IP 或 CIDR：{s}"))?;
    Ok(Cidr::single(ip))
}

/// 环回 / 私网 / 链路本地 / 组播 / 未指定：自动封禁必须跳过，避免误伤内网。
pub fn is_protected_ip(ip: IpAddr) -> bool {
    match normalize_ip(ip) {
        IpAddr::V4(v) => {
            v.is_loopback()
                || v.is_private()
                || v.is_link_local()
                || v.is_multicast()
                || v.is_unspecified()
                || v.is_broadcast()
                || v.octets()[0] == 100 && (v.octets()[1] & 0xc0) == 64 // 100.64/10 CGNAT
        }
        IpAddr::V6(v) => {
            v.is_loopback()
                || v.is_unspecified()
                || v.is_multicast()
                || (v.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (v.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

/// 判断 IP 是否落在某个 CIDR 文本内（面板查询用，单条）
pub fn ip_in_cidr(ip: IpAddr, cidr: &Cidr) -> bool {
    let key = IpKey::from_addr(ip);
    key.is_v6() == cidr.v6 && key.raw() >= cidr.start && key.raw() <= cidr.end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_v4_cidr() {
        let c = parse_target("1.2.3.0/24").unwrap();
        assert_eq!(c.start, 0x01020300);
        assert_eq!(c.end, 0x010203ff);
        assert_eq!(c.prefix, 24);
        assert_eq!(c.to_text(), "1.2.3.0/24");
    }

    #[test]
    fn parse_single_and_range() {
        let s = parse_target("8.8.8.8").unwrap();
        assert!(s.is_single());
        assert_eq!(s.to_text(), "8.8.8.8");
        let r = parse_target("1.2.3.10-1.2.3.50").unwrap();
        assert_eq!(r.start, 0x0102030a);
        assert_eq!(r.end, 0x01020332);
    }

    #[test]
    fn v4_mapped_folds_to_v4() {
        let k = IpKey::parse("::ffff:1.2.3.4").unwrap();
        assert_eq!(k, IpKey::V4(0x01020304));
        assert_eq!(normalize_ip_str("::ffff:1.2.3.4").unwrap(), "1.2.3.4");
    }

    #[test]
    fn split_range_to_cidrs() {
        // 1.2.3.10-1.2.3.13 => 10/31 + 12/31
        let r = parse_target("1.2.3.10-1.2.3.13").unwrap();
        let parts = r.to_cidrs();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].to_text(), "1.2.3.10/31");
        assert_eq!(parts[1].to_text(), "1.2.3.12/31");
        // 整段 /24 不应被拆碎
        let c = parse_target("1.2.3.0/24").unwrap();
        assert_eq!(c.to_cidrs().len(), 1);
    }

    #[test]
    fn invalid_inputs() {
        assert!(parse_target("1.2.3.4/33").is_err());
        assert!(parse_target("not-an-ip").is_err());
        assert!(parse_target("").is_err());
    }

    #[test]
    fn protected_ranges() {
        assert!(is_protected_ip("127.0.0.1".parse().unwrap()));
        assert!(is_protected_ip("10.0.0.5".parse().unwrap()));
        assert!(is_protected_ip("192.168.1.1".parse().unwrap()));
        assert!(is_protected_ip("::1".parse().unwrap()));
        assert!(!is_protected_ip("8.8.8.8".parse().unwrap()));
    }
}
