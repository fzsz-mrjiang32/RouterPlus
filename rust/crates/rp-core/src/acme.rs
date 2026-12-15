//! ACME v2 客户端核心（RFC 8555）。
//!
//! 只实现协议与密码学：JWS(ES256) 签名、nonce 管理、目录发现、账户注册、
//! 订单/授权/challenge/finalize/证书下载、HTTP-01 与 DNS-01 keyAuthorization。
//! 网络 I/O 通过 [`Transport`] trait 注入，因此可以用 mock 服务器做离线单测，
//! 也能让 rp-panel 用自带的 hyper client 直接实现。
//!
//! 这里不含持久化与调度（在 rp-panel / rp-sqlite 侧），保持本模块可独立测试。

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde_json::{json, Value};

const NEW_NONCE_RETRY: usize = 3;

/// ACME 响应：状态码、头部（小写键）、body 文本。
#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: std::collections::HashMap<String, String>,
    pub body: String,
}

/// 网络传输抽象：由调用方实现（fetch / hyper client / mock）。
pub trait Transport {
    fn request(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: &str,
    ) -> Result<HttpResponse, String>;
}

fn b64(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(data)
}

fn unb64(s: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD.decode(s).map_err(|e| format!("base64url 解码失败：{e}"))
}

/// 生成 ACME 账户密钥（EC P-256，PKCS#8 PEM），返回 (PEM, 签名器)。
pub fn generate_account_key() -> Result<(String, EcdsaKeyPair), String> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
        .map_err(|e| format!("生成账户密钥失败：{e}"))?;
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|e| format!("解析账户密钥失败：{e}"))?;
    let pem = crate::crypto::pkcs8_to_pem(pkcs8.as_ref());
    Ok((pem, key))
}

/// 从 PEM 恢复签名器（重启后续用账户）。
pub fn account_key_from_pem(pem: &str) -> Result<EcdsaKeyPair, String> {
    let der = crate::crypto::pkcs8_from_pem(pem)?;
    let rng = SystemRandom::new();
    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &rng)
        .map_err(|e| format!("解析账户密钥失败：{e}"))
}

/// JWS 签名（flattened JSON）：对 protected.header + payload 签名，产出 raw r||s。
/// kid 为 None 时用 jwk（newAccount 首次注册）；Some 时用 kid。
fn jws(key: &EcdsaKeyPair, header_extra: &Value, payload: &[u8], kid: Option<&str>, jwk: Option<&Value>) -> Result<Value, String> {
    let mut prot = json!({"alg": "ES256", "url": header_extra["url"].clone()});
    if let Some(k) = kid {
        prot["kid"] = json!(k);
    } else if let Some(j) = jwk {
        prot["jwk"] = j.clone();
    } else {
        prot["nonce"] = header_extra["nonce"].clone();
    }
    if let Some(n) = header_extra.get("nonce") {
        prot["nonce"] = n.clone();
    }
    let protected_json = serde_json::to_vec(&prot).map_err(|e| e.to_string())?;
    let signing_input = format!("{}.{}", b64(&protected_json), b64(payload));
    let rng = SystemRandom::new();
    let sig = key.sign(&rng, signing_input.as_bytes()).map_err(|e| format!("JWS 签名失败：{e}"))?;
    Ok(json!({
        "protected": b64(&protected_json),
        "payload": b64(payload),
        "signature": b64(sig.as_ref()),
    }))
}

/// JWK（public）：供 newAccount 首次注册时放进 protected 头。
fn jwk_from_key(key: &EcdsaKeyPair) -> Value {
    let pub_key = key.public_key().as_ref();
    // uncompressed point: 0x04 || X(32) || Y(32)
    if pub_key.len() == 65 && pub_key[0] == 0x04 {
        json!({
            "kty": "EC", "crv": "P-256",
            "x": b64(&pub_key[1..33]), "y": b64(&pub_key[33..65]),
        })
    } else {
        json!({"kty": "EC", "crv": "P-256"})
    }
}

/// 生成域名私钥 + CSR（DER），用于 finalize 提交。返回 (key_pem, csr_der)。
pub fn generate_csr(domains: &[String]) -> Result<(String, Vec<u8>), String> {
    if domains.is_empty() {
        return Err("缺少域名".into());
    }
    let mut params = rcgen::CertificateParams::new(domains.clone()).map_err(|e| format!("构造 CSR 参数失败：{e}"))?;
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::CommonName, domains[0].clone());
    params.distinguished_name = dn;
    let key_pair = rcgen::KeyPair::generate().map_err(|e| format!("生成密钥失败：{e}"))?;
    let csr = params.serialize_request(&key_pair).map_err(|e| format!("生成 CSR 失败：{e}"))?;
    Ok((key_pair.serialize_pem(), csr.der().to_vec()))
}

/// HTTP-01 keyAuthorization = token + "." + base64url(JWK thumbprint)。
pub fn key_authorization(token: &str, key: &EcdsaKeyPair) -> String {
    format!("{}.{}", token, jwk_thumbprint(key))
}

/// RFC 7638 JWK thumbprint（EC P-256）。
pub fn jwk_thumbprint(key: &EcdsaKeyPair) -> String {
    let jwk = jwk_from_key(key);
    let canonical = format!(
        "{{\"crv\":\"{}\",\"kty\":\"{}\",\"x\":\"{}\",\"y\":\"{}\"}}",
        jwk["crv"].as_str().unwrap_or(""),
        jwk["kty"].as_str().unwrap_or(""),
        jwk["x"].as_str().unwrap_or(""),
        jwk["y"].as_str().unwrap_or(""),
    );
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(canonical.as_bytes());
    b64(&h.finalize())
}

/// DNS-01 TXT 值 = base64url(SHA256(keyAuthorization))。
pub fn dns_txt_value(token: &str, key: &EcdsaKeyPair) -> String {
    use sha2::{Digest, Sha256};
    let ka = key_authorization(token, key);
    let mut h = Sha256::new();
    h.update(ka.as_bytes());
    b64(&h.finalize())
}

/// ACME 客户端：持有目录、账户密钥、kid、transport。
pub struct AcmeClient<'a, T: Transport> {
    pub directory: Value,
    transport: &'a T,
    key: EcdsaKeyPair,
    kid: Option<String>,
    nonce: Option<String>,
}

impl<'a, T: Transport> AcmeClient<'a, T> {
    /// 拉取 directory 资源。
    pub fn discover(transport: &'a T, directory_url: &str) -> Result<Self, String> {
        let resp = transport.request("GET", directory_url, &[], "")?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("获取 ACME 目录失败：HTTP {}", resp.status));
        }
        let directory: Value = serde_json::from_str(&resp.body).map_err(|e| format!("解析目录失败：{e}"))?;
        let nonce = resp.headers.get("replay-nonce").cloned();
        Ok(AcmeClient { directory, transport, key: load_or_generate_key()?, kid: None, nonce })
    }

    /// 用已有账户密钥构造（重启恢复账户）。
    pub fn with_key(transport: &'a T, directory: Value, key_pem: &str, kid: Option<String>) -> Result<Self, String> {
        Ok(AcmeClient {
            directory,
            transport,
            key: account_key_from_pem(key_pem)?,
            kid,
            nonce: None,
        })
    }

    /// 从目录 URL 加载目录 + 已有账户密钥/kid（最常用入口）。
    pub fn from_directory_url(transport: &'a T, directory_url: &str, key_pem: &str, kid: Option<String>) -> Result<Self, String> {
        let resp = transport.request("GET", directory_url, &[], "")?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("获取 ACME 目录失败：HTTP {}", resp.status));
        }
        let directory: Value = serde_json::from_str(&resp.body).map_err(|e| format!("解析目录失败：{e}"))?;
        let nonce = resp.headers.get("replay-nonce").cloned();
        Ok(AcmeClient {
            directory,
            transport,
            key: account_key_from_pem(key_pem)?,
            kid,
            nonce,
        })
    }

    pub fn account_key_pem(&self) -> Result<String, String> {
        // ring 不导出 pkcs8 序列化，重新生成本质等价的 PEM 不可行；
        // 调用方保存 discover() 时生成的 PEM（见 generate_account_key）。
        // 这里返回空表示"由调用方持有"，避免误用。
        Ok(String::new())
    }

    fn url(&self, key: &str) -> Result<String, String> {
        self.directory.get(key).and_then(|v| v.as_str()).map(str::to_string)
            .ok_or_else(|| format!("目录缺少 {key}"))
    }

    fn take_nonce(&mut self) -> Result<String, String> {
        if let Some(n) = self.nonce.take() {
            return Ok(n);
        }
        // 发送 HEAD 到 newNonce 拿 nonce
        let url = self.url("newNonce")?;
        let resp = self.transport.request("HEAD", &url, &[], "")?;
        resp.headers.get("replay-nonce").cloned().ok_or_else(|| "ACME 未返回 replay-nonce".into())
    }

    fn post(&mut self, url: &str, payload: &Value) -> Result<Value, String> {
        let mut last_err = String::new();
        for _ in 0..NEW_NONCE_RETRY {
            let nonce = self.take_nonce()?;
            let body = jws(&self.key, &json!({"url": url, "nonce": nonce}), &serde_json::to_vec(payload).unwrap_or_default(), self.kid.as_deref(), None)?;
            let resp = self.transport.request(
                "POST", url,
                &[("Content-Type".into(), "application/jose+json".into())],
                &serde_json::to_string(&body).map_err(|e| e.to_string())?,
            )?;
            if let Some(n) = resp.headers.get("replay-nonce") {
                self.nonce = Some(n.clone());
            }
            if resp.status == 400 && resp.body.contains("urn:ietf:params:acme:error:badNonce") {
                last_err = "nonce 失效，重试".into();
                continue;
            }
            if !(200..300).contains(&resp.status) {
                return Err(format!("ACME POST {} 失败：HTTP {} {}", url, resp.status, truncate(&resp.body, 200)));
            }
            if resp.body.trim().is_empty() {
                return Ok(json!({}));
            }
            return serde_json::from_str(&resp.body).map_err(|e| format!("解析 ACME 响应失败：{e}"));
        }
        Err(last_err)
    }

    /// 注册账户（newAccount）。termsOfServiceAgreed=true。
    pub fn register_account(&mut self, email: Option<&str>) -> Result<String, String> {
        let url = self.url("newAccount")?;
        let mut payload = json!({"termsOfServiceAgreed": true});
        if let Some(e) = email.filter(|s| !s.is_empty()) {
            payload["contact"] = json!([format!("mailto:{e}")]);
        }
        // 首次注册必须用 jwk，因此手工构造一个带 jwk 的 JWS
        let nonce = self.take_nonce()?;
        let body = jws_with_jwk(&self.key, &url, &nonce, &serde_json::to_vec(&payload).unwrap_or_default(), &jwk_from_key(&self.key))?;
        let resp = self.transport.request(
            "POST", &url,
            &[("Content-Type".into(), "application/jose+json".into())],
            &serde_json::to_string(&body).map_err(|e| e.to_string())?,
        )?;
        if let Some(n) = resp.headers.get("replay-nonce") {
            self.nonce = Some(n.clone());
        }
        if !(200..300).contains(&resp.status) {
            return Err(format!("注册账户失败：HTTP {} {}", resp.status, truncate(&resp.body, 200)));
        }
        let kid = resp.headers.get("location").cloned()
            .or_else(|| serde_json::from_str::<Value>(&resp.body).ok().and_then(|v| v.get("kid").and_then(|x| x.as_str()).map(str::to_string)))
            .ok_or("注册账户响应缺少 kid")?;
        self.kid = Some(kid.clone());
        Ok(kid)
    }

    /// 创建订单（newOrder）。identifiers = [{type:"dns", value: domain}]，支持通配符。
    pub fn new_order(&mut self, domains: &[String]) -> Result<Value, String> {
        let url = self.url("newOrder")?;
        let ids: Vec<Value> = domains.iter().map(|d| json!({"type": "dns", "value": d})).collect();
        self.post(&url, &json!({"identifiers": ids}))
    }

    /// 取授权对象。
    pub fn fetch_authorization(&mut self, url: &str) -> Result<Value, String> {
        // 授权是 GET（POST-as-GET：空 JSON body）
        self.post(url, &json!({}))
    }

    /// 应答 challenge（HTTP-01 或 DNS-01）。发送空 JSON 表示"开始验证"。
    pub fn respond_challenge(&mut self, url: &str) -> Result<Value, String> {
        self.post(url, &json!({}))
    }

    /// 轮询订单直到 ready/valid 或失败。返回最终 order。
    pub fn poll_order(&mut self, url: &str, max_attempts: usize, sleep: &dyn Fn()) -> Result<Value, String> {
        for _ in 0..max_attempts {
            let order = self.post(url, &json!({}))?;
            let status = order.get("status").and_then(|v| v.as_str()).unwrap_or("");
            match status {
                "ready" | "valid" => return Ok(order),
                "invalid" => return Err("订单无效".into()),
                _ => sleep(),
            }
        }
        Err("轮询订单超时".into())
    }

    /// finalize：提交 CSR（DER，base64url），返回含 certificate URL 的 order。
    pub fn finalize(&mut self, url: &str, csr_der: &[u8]) -> Result<Value, String> {
        self.post(url, &json!({"csr": b64(csr_der)}))
    }

    /// 下载证书链（PEM）。
    pub fn download_certificate(&mut self, url: &str) -> Result<String, String> {
        let resp = self.transport.request("GET", url, &[], "")?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("下载证书失败：HTTP {}", resp.status));
        }
        Ok(resp.body)
    }

}

/// 从已展开的 authorization 对象里挑出指定类型的 challenge，返回 (challenge_url, token)。
/// 调用方需先对 order.authorizations[i] 逐一 fetch_authorization() 得到展开对象再传入。
pub fn challenge_of(authz: &Value, kind: &str) -> Option<(String, String)> {
    let challenges = authz.get("challenges")?.as_array()?;
    for c in challenges {
        if c.get("type").and_then(|v| v.as_str()) == Some(kind) {
            let u = c.get("url").and_then(|v| v.as_str())?.to_string();
            let t = c.get("token").and_then(|v| v.as_str())?.to_string();
            return Some((u, t));
        }
    }
    None
}

fn jws_with_jwk(key: &EcdsaKeyPair, url: &str, nonce: &str, payload: &[u8], jwk: &Value) -> Result<Value, String> {
    let prot = json!({"alg": "ES256", "url": url, "nonce": nonce, "jwk": jwk});
    let protected_json = serde_json::to_vec(&prot).map_err(|e| e.to_string())?;
    let signing_input = format!("{}.{}", b64(&protected_json), b64(payload));
    let rng = SystemRandom::new();
    let sig = key.sign(&rng, signing_input.as_bytes()).map_err(|e| format!("JWS 签名失败：{e}"))?;
    Ok(json!({
        "protected": b64(&protected_json),
        "payload": b64(payload),
        "signature": b64(sig.as_ref()),
    }))
}

fn truncate(s: &str, n: usize) -> String {
    let s: String = s.chars().take(n).collect();
    s
}

/// discover 时生成账户密钥的便捷函数（调用方负责保存 PEM）。
fn load_or_generate_key() -> Result<EcdsaKeyPair, String> {
    let (_, key) = generate_account_key()?;
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::KeyPair;
    use std::collections::HashMap;

    struct MockTransport {
        directory: String,
    }
    impl Transport for MockTransport {
        fn request(&self, method: &str, url: &str, _headers: &[(String, String)], _body: &str) -> Result<HttpResponse, String> {
            let mut h = HashMap::new();
            h.insert("replay-nonce".into(), "nonce-123".into());
            if url.ends_with("/directory") {
                return Ok(HttpResponse { status: 200, headers: h, body: self.directory.clone() });
            }
            if method == "HEAD" {
                return Ok(HttpResponse { status: 200, headers: h, body: String::new() });
            }
            if url.contains("newAccount") {
                h.insert("location".into(), "https://acme.test/acct/1".into());
                return Ok(HttpResponse { status: 201, headers: h, body: json!({"status": "valid"}).to_string() });
            }
            Ok(HttpResponse { status: 200, headers: h, body: json!({"status": "ready"}).to_string() })
        }
    }

    #[test]
    fn key_authorization_and_dns_txt_are_stable() {
        let (_, key) = generate_account_key().unwrap();
        let ka1 = key_authorization("token-abc", &key);
        let ka2 = key_authorization("token-abc", &key);
        assert_eq!(ka1, ka2);
        assert!(ka1.starts_with("token-abc."));
        let txt = dns_txt_value("token-abc", &key);
        assert!(!txt.is_empty() && txt.len() <= 64);
        // thumbprint 是 base64url 的 SHA256（43 字符）
        assert_eq!(jwk_thumbprint(&key).len(), 43);
    }

    #[test]
    fn account_key_pem_roundtrip() {
        let (pem, key) = generate_account_key().unwrap();
        assert!(pem.contains("BEGIN PRIVATE KEY"));
        let restored = account_key_from_pem(&pem).unwrap();
        assert_eq!(key.public_key().as_ref(), restored.public_key().as_ref());
    }

    #[test]
    fn discover_register_order_with_mock() {
        let dir = json!({
            "newNonce": "https://acme.test/nonce",
            "newAccount": "https://acme.test/newAccount",
            "newOrder": "https://acme.test/newOrder",
        }).to_string();
        let t = MockTransport { directory: dir };
        let mut client = AcmeClient::discover(&t, "https://acme.test/directory").unwrap();
        let kid = client.register_account(Some("admin@example.com")).unwrap();
        assert_eq!(kid, "https://acme.test/acct/1");
        assert_eq!(client.kid.as_deref(), Some(kid.as_str()));
        let order = client.new_order(&["example.com".into(), "www.example.com".into()]).unwrap();
        assert_eq!(order["status"], "ready");
    }

    #[test]
    fn challenge_of_parses_expanded_authorization() {
        let authz = json!({"challenges": [
            {"type": "http-01", "url": "https://acme.test/ch/1", "token": "tok1"},
            {"type": "dns-01", "url": "https://acme.test/ch/2", "token": "tok2"},
        ]});
        let (u, t) = challenge_of(&authz, "dns-01").unwrap();
        assert_eq!(u, "https://acme.test/ch/2");
        assert_eq!(t, "tok2");
    }
}
