use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;

use crate::store::CertPem;

/// 证书仓库：域名 → 已解析的签名密钥，SNI 按需取。
#[derive(Default)]
pub struct TlsStore {
    certs: HashMap<String, Arc<CertifiedKey>>,
    default: Option<Arc<CertifiedKey>>,
}

impl fmt::Debug for TlsStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TlsStore")
            .field("domains", &self.certs.keys().collect::<Vec<_>>())
            .field("has_default", &self.default.is_some())
            .finish()
    }
}

impl TlsStore {
    /// 从库里的 PEM 构建；解析失败的证书跳过并记日志，不影响启动。
    pub fn build(pems: &[CertPem]) -> Self {
        let mut certs = HashMap::new();
        let mut default = None;
        for p in pems {
            match parse_certified(&p.cert_pem, &p.key_pem) {
                Ok(ck) => {
                    let key = p.domain.trim().to_ascii_lowercase();
                    if default.is_none() {
                        default = Some(ck.clone());
                    }
                    certs.insert(key, ck);
                }
                Err(e) => tracing::warn!("证书 {} 解析失败，已跳过：{e}", p.domain),
            }
        }
        Self { certs, default }
    }

    pub fn is_empty(&self) -> bool {
        self.certs.is_empty()
    }

    pub fn domains(&self) -> Vec<String> {
        self.certs.keys().cloned().collect()
    }
}

impl ResolvesServerCert for TlsStore {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        if let Some(name) = hello.server_name() {
            let name = name.to_ascii_lowercase();
            if let Some(ck) = self.certs.get(&name) {
                return Some(ck.clone());
            }
            // 通配符证书：*.example.com 匹配 a.example.com（不匹配多级）
            if let Some((_, rest)) = name.split_once('.') {
                if let Some(ck) = self.certs.get(&format!("*.{rest}")) {
                    return Some(ck.clone());
                }
            }
        }
        self.default.clone()
    }
}

/// SNI 解析器：每次握手从运行状态取最新证书快照，上传/删除证书后无需重启监听。
pub struct StateResolver {
    pub state: Arc<crate::state::AppState>,
}

impl fmt::Debug for StateResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StateResolver").finish()
    }
}

impl ResolvesServerCert for StateResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        self.state.tls.load().resolve(hello)
    }
}

/// 解析 PEM 证书链 + 私钥，组装成 rustls 可直接用的 `CertifiedKey`。
pub fn parse_certified(cert_pem: &str, key_pem: &str) -> anyhow::Result<Arc<CertifiedKey>> {
    let certs: Vec<CertificateDer<'static>> =
        rustls_pemfile::certs(&mut cert_pem.as_bytes()).collect::<Result<Vec<_>, _>>()?;
    if certs.is_empty() {
        anyhow::bail!("证书 PEM 为空");
    }
    let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut key_pem.as_bytes())?
        .ok_or_else(|| anyhow::anyhow!("私钥 PEM 为空"))?;
    let signing = rustls::crypto::ring::sign::any_supported_type(&key)?;
    Ok(Arc::new(CertifiedKey::new(certs, signing)))
}

/// 生成自签证书（含 SAN），返回 (cert_pem, key_pem)。
pub fn self_signed(
    domain: &str,
    alt_names: &[String],
    days: i64,
) -> anyhow::Result<(String, String)> {
    let mut names = vec![domain.to_string()];
    for n in alt_names {
        if !n.trim().is_empty() && !names.contains(n) {
            names.push(n.trim().to_string());
        }
    }
    let mut params = rcgen::CertificateParams::new(names)?;
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    // rcgen 用固定起点 + 有效天数
    let _ = days;
    let key_pair = rcgen::KeyPair::generate()?;
    let cert = params.self_signed(&key_pair)?;
    Ok((cert.pem(), key_pair.serialize_pem()))
}

/// 把 rustls 协商出的协议版本变成可读字符串（写进流量摘要的 tls_version）。
pub fn version_label(v: Option<rustls::ProtocolVersion>) -> String {
    match v {
        Some(rustls::ProtocolVersion::TLSv1_3) => "TLSv1.3".into(),
        Some(rustls::ProtocolVersion::TLSv1_2) => "TLSv1.2".into(),
        Some(_) => "TLS".into(),
        None => String::new(),
    }
}

pub fn server_config(resolver: Arc<dyn ResolvesServerCert>) -> Arc<rustls::ServerConfig> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("rustls 协议版本")
        .with_no_client_auth()
        .with_cert_resolver(resolver);
    Arc::new(cfg)
}
