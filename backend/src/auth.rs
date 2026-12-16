use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use rand::rngs::OsRng;
use rand::RngCore;
use sqlx::SqlitePool;

use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::store::now;

/// 随机 token（十六进制）。
pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

/// 会话令牌/API Key 的存储形态：sha256 十六进制。
/// 库里只留摘要，读走数据库也换不回可用的令牌。
pub fn token_hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn hash_password(password: &str) -> AppResult<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| AppError::Internal(format!("口令哈希失败：{e}")))
}

/// 账号不存在时用来跑一次等价开销的哈希，避免用响应时间枚举用户名。
pub fn dummy_hash() -> &'static str {
    static DUMMY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DUMMY.get_or_init(|| {
        hash_password(&random_token(16)).unwrap_or_else(|_| {
            // 极端情况下退回一个固定的合法 Argon2 串，保证比较逻辑不短路
            "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$W7Y9t0kQ3g0l1oQ9dVm1oQ"
                .to_string()
        })
    })
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

/// 建会话：返回 (明文 token, 过期时间)。库里只落 sha256。
pub async fn create_session(
    pool: &SqlitePool,
    user_id: i64,
    ttl_secs: i64,
    ip: &str,
    ua: &str,
) -> AppResult<(String, i64)> {
    let token = random_token(32);
    let expires_at = now() + ttl_secs;
    sqlx::query(
        "INSERT INTO sessions(token_hash, user_id, created_at, expires_at, ip, ua) VALUES(?, ?, ?, ?, ?, ?)",
    )
    .bind(token_hash(&token))
    .bind(user_id)
    .bind(now())
    .bind(expires_at)
    .bind(ip)
    .bind(ua)
    .execute(pool)
    .await?;
    Ok((token, expires_at))
}

/// 校验会话：有效则返回 (user_id, username, role)。
pub async fn verify_session(
    pool: &SqlitePool,
    token: &str,
) -> AppResult<Option<(i64, String, String)>> {
    let row = sqlx::query_as::<_, (i64, String, String)>(
        "SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    )
    .bind(token_hash(token))
    .bind(now())
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

pub async fn delete_session(pool: &SqlitePool, token: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
        .bind(token_hash(token))
        .execute(pool)
        .await?;
    Ok(())
}

/// 改口令后吊销该用户的全部会话，可保留当前这一条。
pub async fn revoke_user_sessions(
    pool: &SqlitePool,
    user_id: i64,
    keep: Option<&str>,
) -> AppResult<u64> {
    let res = match keep {
        Some(token) => {
            sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
                .bind(user_id)
                .bind(token_hash(token))
                .execute(pool)
                .await?
        }
        None => {
            sqlx::query("DELETE FROM sessions WHERE user_id = ?")
                .bind(user_id)
                .execute(pool)
                .await?
        }
    };
    Ok(res.rows_affected())
}

pub async fn find_user(pool: &SqlitePool, username: &str) -> AppResult<Option<(i64, String)>> {
    let row = sqlx::query_as::<_, (i64, String)>(
        "SELECT id, password_hash FROM users WHERE username = ?",
    )
    .bind(username)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

pub async fn find_user_role(pool: &SqlitePool, user_id: i64) -> AppResult<String> {
    let role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(role.unwrap_or_else(|| "viewer".into()))
}

pub async fn update_password(pool: &SqlitePool, user_id: i64, new_hash: &str) -> AppResult<()> {
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(new_hash)
        .bind(user_id)
        .execute(pool)
        .await?;
    // 会话吊销交给调用方（要保留当前这一条），这里只改口令
    Ok(())
}
