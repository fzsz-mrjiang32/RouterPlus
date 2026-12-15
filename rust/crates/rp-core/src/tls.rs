//! TLS 终止所需的证书处理：PEM 解析、自签证书生成、按 SNI 选择证书。
//!
//! 这里只做「证书 → 可用密钥」的转换与选择，不涉及 ACME 签发流程；
//! 引擎与面板共用本模块，保证两边对同一份 PEM 的校验口径一致。

use rustls::crypto::ring::default_provider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls::ServerConfig;
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::sync::Arc;

/// 数据库中的一条证书记录（`certificate` 表）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CertRecord {
    pub id: String,
    pub domain: String,
    #[serde(default)]
    pub alt_names: Vec<String>,
    pub cert_pem: String,
    pub key_pem: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

impl CertRecord {
    /// 该证书覆盖的主机名：`domain` + `alt_names`，统一小写、去重。
    pub fn names(&self) -> Vec<String> {
        let mut out = Vec::new();
        for n in std::iter::once(&self.domain).chain(self.alt_names.iter()) {
            let n = n.trim().trim_end_matches('.').to_ascii_lowercase();
            // "*" 只表示「默认/兜底证书」，不作为可匹配的主机名
            if !n.is_empty() && n != "*" && !out.contains(&n) {
                out.push(n);
            }
        }
        out
    }
}

/// 从 PEM 解析出的证书元信息。
#[derive(Clone, Debug, PartialEq)]
pub struct CertMeta {
    /// SAN 里的 DNS 名称（没有 SAN 时回退到 CN）
    pub names: Vec<String>,
    pub expires_at: Option<i64>,
    pub chain_len: usize,
}

/// 自签证书生成结果。
#[derive(Clone, Debug)]
pub struct GeneratedCert {
    pub cert_pem: String,
    pub key_pem: String,
    pub names: Vec<String>,
    pub expires_at: i64,
}

fn normalize_names(domain: &str, alt_names: &[String]) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    let mut push = |raw: &str| -> Result<(), String> {
        let n = raw.trim().trim_end_matches('.').to_ascii_lowercase();
        if n.is_empty() {
            return Ok(());
        }
        if n.contains('/') || n.contains(' ') || n.contains('\0') {
            return Err(format!("主机名不合法：{raw}"));
        }
        if n.starts_with("*.") {
            let rest = &n[2..];
            if rest.is_empty() || rest.contains('*') {
                return Err(format!("通配主机名不合法：{raw}"));
            }
        } else if n.contains('*') {
            return Err(format!("通配符只能出现在最左侧标签：{raw}"));
        }
        if !names.contains(&n) {
            names.push(n);
        }
        Ok(())
    };
    push(domain)?;
    for a in alt_names {
        push(a)?;
    }
    if names.is_empty() {
        return Err("缺少域名".into());
    }
    Ok(names)
}

/// 生成自签证书（ECDSA P-256，默认 90 天有效）。
pub fn generate_self_signed(domain: &str, alt_names: &[String], days: i64) -> Result<GeneratedCert, String> {
    let names = normalize_names(domain, alt_names)?;
    if days <= 0 || days > 3650 {
        return Err("有效期需在 1~3650 天之间".into());
    }
    let mut params = rcgen::CertificateParams::new(names.clone()).map_err(|e| format!("构造证书参数失败：{e}"))?;
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::CommonName, names[0].clone());
    params.distinguished_name = dn;
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(days);
    let key_pair = rcgen::KeyPair::generate().map_err(|e| format!("生成密钥失败：{e}"))?;
    let cert = params.self_signed(&key_pair).map_err(|e| format!("签发证书失败：{e}"))?;
    Ok(GeneratedCert {
        cert_pem: cert.pem(),
        key_pem: key_pair.serialize_pem(),
        names,
        expires_at: params.not_after.unix_timestamp(),
    })
}

fn pem_certs(cert_pem: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let mut cursor = Cursor::new(cert_pem.as_bytes());
    let certs = rustls_pemfile::certs(&mut cursor)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析证书 PEM 失败：{e}"))?;
    if certs.is_empty() {
        return Err("证书 PEM 中没有任何 CERTIFICATE 块".into());
    }
    Ok(certs)
}

fn pem_key(key_pem: &str) -> Result<PrivateKeyDer<'static>, String> {
    let mut cursor = Cursor::new(key_pem.as_bytes());
    match rustls_pemfile::private_key(&mut cursor).map_err(|e| format!("解析私钥 PEM 失败：{e}"))? {
        Some(k) => Ok(k),
        None => Err("私钥 PEM 中没有任何 PRIVATE KEY 块（支持 PKCS#8 / RSA / SEC1）".into()),
    }
}

/// 解析证书链，返回 SAN 名称与过期时间（供上传证书时补全元信息）。
pub fn parse_cert_pem(cert_pem: &str) -> Result<CertMeta, String> {
    let certs = pem_certs(cert_pem)?;
    let (_, leaf) = x509_parser::parse_x509_certificate(certs[0].as_ref())
        .map_err(|e| format!("解析 X.509 证书失败：{e}"))?;
    let mut names: Vec<String> = Vec::new();
    if let Ok(Some(ext)) = leaf.subject_alternative_name() {
        for gn in ext.value.general_names.iter() {
            if let x509_parser::extensions::GeneralName::DNSName(d) = gn {
                let n = d.trim().trim_end_matches('.').to_ascii_lowercase();
                if !n.is_empty() && !names.contains(&n) {
                    names.push(n);
                }
            }
        }
    }
    if names.is_empty() {
        for cn in leaf.subject().iter_common_name() {
            if let Ok(s) = cn.as_str() {
                let n = s.trim().trim_end_matches('.').to_ascii_lowercase();
                if !n.is_empty() {
                    names.push(n);
                }
            }
        }
    }
    Ok(CertMeta {
        names,
        expires_at: Some(leaf.validity().not_after.timestamp()),
        chain_len: certs.len(),
    })
}

/// 把 PEM 证书链 + 私钥转换成 rustls 可用的 `CertifiedKey`，并校验两者匹配。
pub fn build_certified_key(cert_pem: &str, key_pem: &str) -> Result<Arc<CertifiedKey>, String> {
    let certs = pem_certs(cert_pem)?;
    let key = pem_key(key_pem)?;
    let provider = default_provider();
    let signing_key = provider
        .key_provider
        .load_private_key(key)
        .map_err(|e| format!("私钥不受支持：{e}"))?;
    let ck = CertifiedKey::new(certs, signing_key);
    ck.keys_match().map_err(|e| format!("证书与私钥不匹配：{e}"))?;
    Ok(Arc::new(ck))
}

#[derive(Clone)]
struct CertEntry {
    id: String,
    domain: String,
    names: Vec<String>,
    key: Arc<CertifiedKey>,
    expires_at: Option<i64>,
}

/// 证书表：按 SNI 精确 → 通配 → 兜底证书的顺序选择。
///
/// 由 `ArcSwap` 整体替换，读路径无锁；每次配置变更（`config.changed`）重建。
#[derive(Clone, Default)]
pub struct CertStore {
    entries: Vec<CertEntry>,
}

impl std::fmt::Debug for CertStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CertStore")
            .field("entries", &self.entries.iter().map(|e| (&e.id, &e.domain, &e.names)).collect::<Vec<_>>())
            .finish()
    }
}

impl CertStore {
    /// 从数据库记录构建；解析失败的记录跳过并返回告警，不影响其他证书。
    pub fn build(records: &[CertRecord], now: i64) -> (Self, Vec<String>) {
        let mut warnings = Vec::new();
        let mut entries: Vec<CertEntry> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for r in records {
            let names = r.names();
            if names.is_empty() && r.domain != "*" {
                warnings.push(format!("证书 {}（{}）没有可用域名，已跳过", r.id, r.domain));
                continue;
            }
            if let Some(exp) = r.expires_at {
                if exp <= now {
                    warnings.push(format!("证书 {}（{}）已于 {} 过期，已跳过", r.id, r.domain, exp));
                    continue;
                }
            }
            let key = match build_certified_key(&r.cert_pem, &r.key_pem) {
                Ok(k) => k,
                Err(e) => {
                    warnings.push(format!("证书 {}（{}）无效：{e}", r.id, r.domain));
                    continue;
                }
            };
            let mut usable = Vec::new();
            for n in names {
                if seen.contains(&n) {
                    warnings.push(format!("主机名 {n} 被多张证书声明，保留先加载的那张"));
                    continue;
                }
                seen.push(n.clone());
                usable.push(n);
            }
            if usable.is_empty() && r.domain != "*" {
                continue;
            }
            entries.push(CertEntry { id: r.id.clone(), domain: r.domain.clone(), names: usable, key, expires_at: r.expires_at });
        }
        (CertStore { entries }, warnings)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// 已加载证书的摘要（不含私钥），用于 `/status` 与面板展示。
    pub fn summary(&self) -> Vec<serde_json::Value> {
        self.entries
            .iter()
            .map(|e| serde_json::json!({"id": e.id, "domain": e.domain, "names": e.names, "expiresAt": e.expires_at}))
            .collect()
    }

    /// 按 SNI 选择证书。`sni = None`（客户端未带 SNI，如按 IP 直连）时走兜底。
    pub fn resolve(&self, sni: Option<&str>) -> Option<Arc<CertifiedKey>> {
        let host = sni.map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase()).unwrap_or_default();
        if !host.is_empty() {
            if let Some(e) = self.entries.iter().find(|e| e.names.iter().any(|n| n == &host)) {
                return Some(e.key.clone());
            }
            // 通配只匹配一层标签：*.example.com 匹配 a.example.com，不匹配 a.b.example.com
            if let Some(e) = self.entries.iter().find(|e| {
                e.names.iter().any(|n| match n.strip_prefix("*.") {
                    Some(suffix) => {
                        host.len() > suffix.len() + 1
                            && host.ends_with(&format!(".{suffix}"))
                            && !host[..host.len() - suffix.len() - 1].contains('.')
                    }
                    None => false,
                })
            }) {
                return Some(e.key.clone());
            }
        }
        // 兜底：显式声明的默认证书（domain 为空或 "*"），否则单证书部署直接用它
        if let Some(e) = self.entries.iter().find(|e| e.domain.is_empty() || e.domain == "*") {
            return Some(e.key.clone());
        }
        if self.entries.len() == 1 {
            return Some(self.entries[0].key.clone());
        }
        None
    }
}

impl ResolvesServerCert for CertStore {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        CertStore::resolve(self, hello.server_name())
    }
}

/// 构建只走 HTTP/1.1 的 TLS 服务端配置（数据面是 http1 解析，ALPN 不能声明 h2）。
/// 传入的 resolver 决定每次握手用哪张证书（引擎传热更新包装，测试可直接传 `Arc<CertStore>`）。
pub fn server_config(resolver: Arc<dyn ResolvesServerCert>) -> Result<Arc<ServerConfig>, String> {
    // 进程级默认 provider 没装时，rustls 的部分路径会 panic；这里幂等安装一次
    let _ = default_provider().install_default();
    let provider = Arc::new(default_provider());
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS 协议版本配置失败：{e}"))?
        .with_no_client_auth()
        .with_cert_resolver(resolver);
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    cfg.max_early_data_size = 0;
    Ok(Arc::new(cfg))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, domain: &str, alt: &[&str]) -> CertRecord {
        let alts: Vec<String> = alt.iter().map(|s| s.to_string()).collect();
        let g = generate_self_signed(domain, &alts, 30).unwrap();
        CertRecord {
            id: id.into(),
            domain: domain.into(),
            alt_names: alts,
            cert_pem: g.cert_pem,
            key_pem: g.key_pem,
            source: "self_signed".into(),
            expires_at: Some(g.expires_at),
        }
    }

    #[test]
    fn generate_and_parse_roundtrip() {
        let g = generate_self_signed("Example.COM", &["www.example.com".into(), "example.com".into()], 30).unwrap();
        assert_eq!(g.names, vec!["example.com", "www.example.com"]);
        let meta = parse_cert_pem(&g.cert_pem).unwrap();
        assert_eq!(meta.names, vec!["example.com", "www.example.com"]);
        assert_eq!(meta.chain_len, 1);
        assert!(meta.expires_at.unwrap() > 0);
        // 私钥与证书匹配
        assert!(build_certified_key(&g.cert_pem, &g.key_pem).is_ok());
    }

    #[test]
    fn rejects_bad_names_and_days() {
        assert!(generate_self_signed("", &[], 30).is_err());
        assert!(generate_self_signed("a..b", &[], 0).is_err());
        assert!(generate_self_signed("a.b", &["*.*.c".into()], 30).is_err());
        assert!(generate_self_signed("a.b", &[], 99999).is_err());
        assert!(generate_self_signed("a b", &[], 30).is_err());
    }

    #[test]
    fn mismatched_key_is_rejected() {
        let a = generate_self_signed("a.test", &[], 30).unwrap();
        let b = generate_self_signed("b.test", &[], 30).unwrap();
        let err = build_certified_key(&a.cert_pem, &b.key_pem).unwrap_err();
        assert!(err.contains("不匹配"), "unexpected: {err}");
    }

    #[test]
    fn garbage_pem_is_rejected() {
        assert!(build_certified_key("not a pem", "also not").is_err());
        let g = generate_self_signed("a.test", &[], 30).unwrap();
        assert!(build_certified_key(&g.cert_pem, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n").is_err());
    }

    #[test]
    fn sni_resolution_exact_wildcard_fallback() {
        let recs = vec![record("c1", "a.test", &["www.a.test"]), record("c2", "*.wild.test", &[])];
        let (store, warn) = CertStore::build(&recs, 0);
        assert!(warn.is_empty(), "{warn:?}");
        assert!(store.resolve(Some("A.TEST.")).is_some());
        assert!(store.resolve(Some("www.a.test")).is_some());
        assert!(store.resolve(Some("x.wild.test")).is_some());
        // 通配只匹配一层
        assert!(store.resolve(Some("x.y.wild.test")).is_none());
        assert!(store.resolve(Some("other.test")).is_none());
        // 无 SNI 且多证书无兜底 → None
        assert!(store.resolve(None).is_none());
    }

    #[test]
    fn single_cert_serves_as_default() {
        let (store, _) = CertStore::build(&[record("c1", "only.test", &[])], 0);
        assert!(store.resolve(Some("anything.test")).is_some());
        assert!(store.resolve(None).is_some());
    }

    #[test]
    fn expired_and_invalid_records_are_skipped() {
        let mut expired = record("old", "old.test", &[]);
        expired.expires_at = Some(10);
        let mut broken = record("bad", "bad.test", &[]);
        broken.key_pem = record("other", "other.test", &[]).key_pem;
        let good = record("ok", "ok.test", &[]);
        let (store, warn) = CertStore::build(&[expired, broken, good], 100);
        assert_eq!(store.len(), 1);
        assert_eq!(warn.len(), 2, "{warn:?}");
        assert!(store.resolve(Some("ok.test")).is_some());
        // 仅剩一张证书时它作为兜底，但过期/损坏的那两张确实没进表
        assert_eq!(store.summary()[0]["id"], "ok");
    }

    #[test]
    fn duplicate_name_keeps_first() {
        let (store, warn) = CertStore::build(&[record("c1", "dup.test", &[]), record("c2", "dup.test", &[])], 0);
        assert_eq!(store.len(), 1);
        assert_eq!(warn.len(), 1);
    }
}
