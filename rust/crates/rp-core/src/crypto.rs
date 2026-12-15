//! 配置/备份信封加解密：与旧 NestJS 后端 `config-crypto.service.ts` 字节级兼容。
//!
//! 旧格式：scrypt(N=16384,r=8,p=1,keylen=32) 派生密钥 + AES-256-GCM 认证加密，
//! 信封为 base64(base64(JSON))。Rust 侧必须能解开旧后端导出的文件，也能导出给旧后端用，
//! 所以参数、字段名、base64 口径全部对齐，不做"差不多"的自研格式。

use aes_gcm::aead::{Aead, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use scrypt::Params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

const FORMAT: &str = "rpplus-config";
const SCHEMA_VERSION: u32 = 1;
const KDF_N: u32 = 16_384;
const KDF_R: u32 = 8;
const KDF_P: u32 = 1;
const KEY_LEN: usize = 32;
const SALT_BYTES: usize = 16;
const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

#[derive(Serialize, Deserialize)]
struct Kdf {
    name: String,
    #[serde(rename = "N")]
    n: u32,
    r: u32,
    p: u32,
    keylen: u32,
    salt: String,
}

#[derive(Serialize, Deserialize)]
struct Cipher {
    alg: String,
    iv: String,
    #[serde(rename = "authTag")]
    auth_tag: String,
    data: String,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    format: String,
    version: u32,
    #[serde(rename = "exportedAt")]
    exported_at: String,
    kdf: Kdf,
    cipher: Cipher,
}

fn check_pass(passphrase: &str) -> Result<(), String> {
    if passphrase.is_empty() {
        return Err("口令不能为空".into());
    }
    if passphrase.len() > 256 {
        return Err("口令过长（上限 256 字符）".into());
    }
    Ok(())
}

fn derive_key(pass: &str, salt: &[u8], n: u32, r: u32, p: u32) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    // scrypt crate 用 log_n = log2(N)；旧后端信封里存的是 N=16384=2^14
    if n < 2 || (n & (n - 1)) != 0 {
        return Err("KDF 参数非法".into());
    }
    let log_n = n.trailing_zeros() as u8;
    let params = Params::new(log_n, r, p, KEY_LEN).map_err(|e| format!("KDF 参数非法：{e}"))?;
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    scrypt::scrypt(pass.as_bytes(), salt, &params, key.as_mut_slice())
        .map_err(|e| format!("密钥派生失败：{e}"))?;
    Ok(key)
}

/// 明文对象 → base64(JSON 信封) 文本，与旧后端 encrypt() 完全一致。
pub fn encrypt(payload: &Value, passphrase: &str) -> Result<String, String> {
    check_pass(passphrase)?;
    use rand::RngCore;
    let mut salt = [0u8; SALT_BYTES];
    let mut iv = [0u8; IV_BYTES];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut iv);

    let key = derive_key(passphrase, &salt, KDF_N, KDF_R, KDF_P)?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_slice()));
    let plaintext = serde_json::to_vec(payload).map_err(|e| format!("序列化失败：{e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&iv), plaintext.as_slice())
        .map_err(|e| format!("加密失败：{e}"))?;
    // aes-gcm 密文尾部 16 字节即 authTag，Node 端是分开存的
    let (data, tag) = ciphertext.split_at(ciphertext.len() - TAG_BYTES);

    let env = Envelope {
        format: FORMAT.into(),
        version: SCHEMA_VERSION,
        exported_at: chrono_like_now(),
        kdf: Kdf {
            name: "scrypt".into(),
            n: KDF_N,
            r: KDF_R,
            p: KDF_P,
            keylen: KEY_LEN as u32,
            salt: B64.encode(salt),
        },
        cipher: Cipher {
            alg: "aes-256-gcm".into(),
            iv: B64.encode(iv),
            auth_tag: B64.encode(tag),
            data: B64.encode(data),
        },
    };
    let json = serde_json::to_vec(&env).map_err(|e| e.to_string())?;
    Ok(B64.encode(json))
}

/// base64(JSON 信封) 文本 → 明文对象；任何校验失败统一返回错误文案。
pub fn decrypt(envelope_text: &str, passphrase: &str) -> Result<Value, String> {
    check_pass(passphrase)?;
    const BAD: &str = "口令错误或配置内容已被篡改";
    let raw = B64.decode(envelope_text.trim().as_bytes()).map_err(|_| "配置文件格式错误".to_string())?;
    let env: Envelope = serde_json::from_slice(&raw).map_err(|_| "配置文件格式错误".to_string())?;
    if env.format != FORMAT {
        return Err("不是 rpplus 配置文件".into());
    }
    if env.version != SCHEMA_VERSION {
        return Err("配置版本不兼容".into());
    }
    if env.cipher.alg != "aes-256-gcm" || env.kdf.name != "scrypt" {
        return Err("不支持的加密算法".into());
    }
    // 敌方构造超大 KDF 参数做 DoS：先卡上限再派生
    let (n, r, p) = (env.kdf.n, env.kdf.r, env.kdf.p);
    if !(2..=65_536).contains(&n) || (n & (n - 1)) != 0 || !(1..=32).contains(&r) || !(1..=16).contains(&p) {
        return Err("配置 KDF 参数非法".into());
    }
    if env.kdf.keylen as usize != KEY_LEN {
        return Err("配置 KDF 参数非法".into());
    }
    let salt = B64.decode(env.kdf.salt.as_bytes()).map_err(|_| "配置文件结构损坏".to_string())?;
    let iv = B64.decode(env.cipher.iv.as_bytes()).map_err(|_| "配置文件结构损坏".to_string())?;
    let tag = B64.decode(env.cipher.auth_tag.as_bytes()).map_err(|_| "配置文件结构损坏".to_string())?;
    let data = B64.decode(env.cipher.data.as_bytes()).map_err(|_| "配置文件结构损坏".to_string())?;
    if salt.len() != SALT_BYTES || iv.len() != IV_BYTES || tag.len() != TAG_BYTES || data.is_empty() {
        return Err("配置文件结构损坏".into());
    }
    let key = derive_key(passphrase, &salt, n, r, p)?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_slice()));
    let mut sealed = data;
    sealed.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
        .map_err(|_| BAD.to_string())?;
    let value: Value = serde_json::from_slice(&plain).map_err(|_| "配置内容解析失败".to_string())?;
    if !value.is_object() {
        return Err("配置内容格式错误".into());
    }
    Ok(value)
}

/// ISO8601 UTC，与 Node `new Date().toISOString()` 口径一致（毫秒 + Z）。
pub fn iso_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs() as i64;
    let millis = now.subsec_millis();
    let dt = time::OffsetDateTime::from_unix_timestamp(secs).unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        millis
    )
}

fn chrono_like_now() -> String {
    iso_now()
}

/// 从 PEM 提取第一个 PRIVATE KEY 块的 DER 内容（供 ACME 账户密钥恢复）。
pub fn pkcs8_from_pem(pem: &str) -> Result<Vec<u8>, String> {
    let mut capture = false;
    let mut b64_body = String::new();
    for line in pem.lines() {
        let t = line.trim();
        if t.contains("PRIVATE KEY") && t.starts_with("-----BEGIN") {
            capture = true;
            continue;
        }
        if t.contains("PRIVATE KEY") && t.starts_with("-----END") {
            break;
        }
        if capture {
            b64_body.push_str(t);
        }
    }
    if b64_body.is_empty() {
        return Err("PEM 中没有 PRIVATE KEY 块".into());
    }
    B64.decode(b64_body.as_bytes()).map_err(|e| format!("PEM base64 解码失败：{e}"))
}

/// 把 DER 编码成标准 base64（带 padding）的 PKCS#8 PEM。
pub fn pkcs8_to_pem(der: &[u8]) -> String {
    let body = B64.encode(der);
    let mut out = String::from("-----BEGIN PRIVATE KEY-----\n");
    for chunk in body.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
        out.push('\n');
    }
    out.push_str("-----END PRIVATE KEY-----\n");
    out
}

/// 便于上层构造配置差异预览：对比两份对象，返回变化的键名。
pub fn diff_keys(before: &Value, after: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    if let (Some(a), Some(b)) = (before.as_object(), after.as_object()) {
        for k in a.keys().chain(b.keys()) {
            if a.get(k) != b.get(k) && !keys.contains(k) {
                keys.push(k.clone());
            }
        }
    }
    keys.sort();
    keys
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn roundtrip_encrypt_decrypt() {
        let payload = json!({"theme": "dark", "consolePath": "/_console", "n": 42});
        let text = encrypt(&payload, "correct horse").unwrap();
        let back = decrypt(&text, "correct horse").unwrap();
        assert_eq!(back, payload);
    }

    #[test]
    fn wrong_password_and_tamper_rejected() {
        let payload = json!({"a": 1});
        let text = encrypt(&payload, "pw").unwrap();
        assert!(decrypt(&text, "wrong").is_err());
        // 改一个字符破坏 base64 或密文
        let mut bad = text.clone();
        bad.replace_range(20..21, if bad.as_bytes()[20] == b'A' { "B" } else { "A" });
        assert!(decrypt(&bad, "pw").is_err());
        assert!(decrypt("not-base64!!", "pw").is_err());
    }

    #[test]
    fn empty_passphrase_rejected() {
        assert!(encrypt(&json!({}), "").is_err());
        assert!(decrypt("whatever", "").is_err());
    }

    #[test]
    fn diff_keys_basic() {
        let a = json!({"x": 1, "y": 2});
        let b = json!({"x": 1, "y": 3, "z": 4});
        assert_eq!(diff_keys(&a, &b), vec!["y", "z"]);
    }
}
