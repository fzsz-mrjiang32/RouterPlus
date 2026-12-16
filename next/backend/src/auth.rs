use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use rand::rngs::OsRng;
use rand::RngCore;
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::store::now;

/// 随机 token（十六进制）。
pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn hash_password(password: &str) -> AppResult<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| AppError::Internal(format!("口令哈希失败：{e}")))
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

/// 建会话：返回 (token, 过期时间)。
pub async fn create_session(
    pool: &SqlitePool,
    user_id: i64,
    ttl_secs: i64,
) -> AppResult<(String, i64)> {
    let token = random_token(32);
    let expires_at = now() + ttl_secs;
    sqlx::query("INSERT INTO sessions(token, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)")
        .bind(&token)
        .bind(user_id)
        .bind(now())
        .bind(expires_at)
        .execute(pool)
        .await?;
    Ok((token, expires_at))
}

/// 校验会话：有效则返回 (user_id, username)。
pub async fn verify_session(pool: &SqlitePool, token: &str) -> AppResult<Option<(i64, String)>> {
    let row = sqlx::query_as::<_, (i64, String)>(
        "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?",
    )
    .bind(token)
    .bind(now())
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

pub async fn delete_session(pool: &SqlitePool, token: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM sessions WHERE token = ?")
        .bind(token)
        .execute(pool)
        .await?;
    Ok(())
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

pub async fn update_password(pool: &SqlitePool, user_id: i64, new_hash: &str) -> AppResult<()> {
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(new_hash)
        .bind(user_id)
        .execute(pool)
        .await?;
    // 改密后清掉该用户其它会话
    sqlx::query("DELETE FROM sessions WHERE user_id = ?")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}
