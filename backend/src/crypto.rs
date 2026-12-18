//! 静态数据保护：证书私钥在 SQLite 里加密存放。
//!
//! 密钥来自 `data/keyring.key`（首次启动生成 32 字节，0600）。这不是 HSM，
//! 目标是把「拖走 routerplus.db 就拿到全部私钥」降级为「还要拿到 keyring」；
//! 备份时必须同时保护 keyring，否则等于没加密（写进 docs 与 release note）。

use std::fs;
use std::path::Path;

use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};

const PREFIX: &str = "enc:v1:";
const KEY_FILE: &str = "keyring.key";

#[derive(Debug)]
pub struct Keyring {
    key: [u8; 32],
}

impl Keyring {
    /// 读取或创建数据目录下的 keyring（0600）。
    pub fn load_or_create(data_dir: &Path) -> anyhow::Result<Self> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join(KEY_FILE);
        let key = if path.exists() {
            let bytes = fs::read(&path)?;
            if bytes.len() != 32 {
                anyhow::bail!("{} 不是 32 字节密钥，拒绝启动", path.display());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            key
        } else {
            let mut key = [0u8; 32];
            SystemRandom::new()
                .fill(&mut key)
                .map_err(|_| anyhow::anyhow!("生成 keyring 失败"))?;
            fs::write(&path, key)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
            }
            key
        };
        Ok(Self { key })
    }

    fn sealing_key(&self) -> LessSafeKey {
        #[allow(deprecated)]
        let key = UnboundKey::new(&AES_256_GCM, &self.key).expect("AES-256 密钥长度固定");
        LessSafeKey::new(key)
    }

    /// 加密成 `enc:v1:<base64(nonce||ciphertext)>`。
    pub fn encrypt(&self, plaintext: &str) -> String {
        let mut nonce_bytes = [0u8; 12];
        if SystemRandom::new().fill(&mut nonce_bytes).is_err() {
            // 极端情况下宁可拒绝写入，也不把明文存进库
            panic!("生成随机 nonce 失败");
        }
        let mut buf = plaintext.as_bytes().to_vec();
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        if let Err(e) = self
            .sealing_key()
            .seal_in_place_append_tag(nonce, Aad::empty(), &mut buf)
        {
            panic!("私钥加密失败：{e}");
        }
        let mut out = nonce_bytes.to_vec();
        out.extend_from_slice(&buf);
        format!(
            "{PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(out)
        )
    }

    /// 解密；非 `enc:v1:` 前缀视为历史明文，原样返回（由启动迁移负责改写）。
    pub fn decrypt(&self, stored: &str) -> String {
        let Some(raw) = stored.strip_prefix(PREFIX) else {
            return stored.to_string();
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(raw) else {
            tracing::warn!("证书私钥密文不是合法 base64，按空处理");
            return String::new();
        };
        if bytes.len() < 12 {
            return String::new();
        }
        let (nonce_bytes, ciphertext) = bytes.split_at(12);
        let mut buf = ciphertext.to_vec();
        let mut nonce = [0u8; 12];
        nonce.copy_from_slice(nonce_bytes);
        match self.sealing_key().open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut buf,
        ) {
            Ok(plain) => String::from_utf8(plain.to_vec()).unwrap_or_default(),
            Err(_) => {
                tracing::warn!("证书私钥解密失败（keyring 被换过？），该证书不可用");
                String::new()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_decrypt_roundtrip_and_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keyring::load_or_create(dir.path()).unwrap();
        let pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
        let sealed = keys.encrypt(pem);
        assert!(sealed.starts_with(PREFIX));
        assert!(!sealed.contains("BEGIN PRIVATE KEY"));
        assert_eq!(keys.decrypt(&sealed), pem);
        // 历史明文原样返回
        assert_eq!(keys.decrypt(pem), pem);
    }

    #[test]
    fn wrong_keyring_cannot_decrypt() {
        let dir = tempfile::tempdir().unwrap();
        let a = Keyring::load_or_create(dir.path()).unwrap();
        let sealed = a.encrypt("secret");
        let other_dir = tempfile::tempdir().unwrap();
        let b = Keyring::load_or_create(other_dir.path()).unwrap();
        assert_eq!(b.decrypt(&sealed), "");
    }
}
