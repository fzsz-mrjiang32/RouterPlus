use serde_json::Value;
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, SqlitePool};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{AppError, AppResult};
use crate::models::*;

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn json_vec(text: &str) -> Vec<String> {
    serde_json::from_str(text).unwrap_or_default()
}

// ── 站点 ──────────────────────────────────────────────────────

fn map_site(r: &SqliteRow) -> Site {
    Site {
        id: r.get("id"),
        name: r.get("name"),
        enabled: r.get::<i64, _>("enabled") != 0,
        listen_port: r.get("listen_port"),
        server_names: json_vec(&r.get::<String, _>("server_names")),
        upstream_scheme: r.get("upstream_scheme"),
        upstream_host: r.get("upstream_host"),
        upstream_port: r.get("upstream_port"),
        upstream_path: r.get("upstream_path"),
        cache_enabled: r.get::<i64, _>("cache_enabled") != 0,
        cache_ttl: r.get("cache_ttl"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
        system: false,
    }
}

const SITE_COLS: &str = "id, name, enabled, listen_port, server_names, upstream_scheme, upstream_host, upstream_port, upstream_path, cache_enabled, cache_ttl, created_at, updated_at";

pub async fn list_sites(pool: &SqlitePool) -> AppResult<Vec<Site>> {
    let rows = sqlx::query(&format!("SELECT {SITE_COLS} FROM sites ORDER BY id DESC"))
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(map_site).collect())
}

pub async fn get_site(pool: &SqlitePool, id: i64) -> AppResult<Option<Site>> {
    let row = sqlx::query(&format!("SELECT {SITE_COLS} FROM sites WHERE id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(map_site))
}

pub async fn create_site(pool: &SqlitePool, input: &SiteInput) -> AppResult<Site> {
    validate_site(input)?;
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO sites(name, enabled, listen_port, server_names, upstream_scheme, upstream_host, upstream_port, upstream_path, cache_enabled, cache_ttl, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(input.name.trim())
    .bind(input.enabled as i64)
    .bind(input.listen_port)
    .bind(serde_json::to_string(&input.server_names)?)
    .bind(&input.upstream_scheme)
    .bind(input.upstream_host.trim())
    .bind(input.upstream_port)
    .bind(&input.upstream_path)
    .bind(input.cache_enabled as i64)
    .bind(input.cache_ttl)
    .bind(ts)
    .bind(ts)
    .execute(pool)
    .await?;
    let id = res.last_insert_rowid();
    get_site(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("站点创建后读不到".into()))
}

pub async fn update_site(pool: &SqlitePool, id: i64, input: &SiteInput) -> AppResult<Site> {
    validate_site(input)?;
    let res = sqlx::query(
        "UPDATE sites SET name=?, enabled=?, listen_port=?, server_names=?, upstream_scheme=?, upstream_host=?, upstream_port=?, upstream_path=?, cache_enabled=?, cache_ttl=?, updated_at=? WHERE id=?",
    )
    .bind(input.name.trim())
    .bind(input.enabled as i64)
    .bind(input.listen_port)
    .bind(serde_json::to_string(&input.server_names)?)
    .bind(&input.upstream_scheme)
    .bind(input.upstream_host.trim())
    .bind(input.upstream_port)
    .bind(&input.upstream_path)
    .bind(input.cache_enabled as i64)
    .bind(input.cache_ttl)
    .bind(now())
    .bind(id)
    .execute(pool)
    .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("站点 {id} 不存在")));
    }
    get_site(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("站点更新后读不到".into()))
}

pub async fn delete_site(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let res = sqlx::query("DELETE FROM sites WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("站点 {id} 不存在")));
    }
    Ok(())
}

fn validate_site(input: &SiteInput) -> AppResult<()> {
    if input.name.trim().is_empty() {
        return Err(AppError::BadRequest("站点名称不能为空".into()));
    }
    if input.upstream_host.trim().is_empty() {
        return Err(AppError::BadRequest("上游主机不能为空".into()));
    }
    if !matches!(input.upstream_scheme.as_str(), "http" | "https") {
        return Err(AppError::BadRequest(
            "upstreamScheme 只能是 http 或 https".into(),
        ));
    }
    if !(1..=65535).contains(&input.upstream_port) {
        return Err(AppError::BadRequest("upstreamPort 超出范围".into()));
    }
    Ok(())
}

// ── 规则 ──────────────────────────────────────────────────────

fn map_rule(r: &SqliteRow) -> Rule {
    Rule {
        id: r.get("id"),
        site_id: r.get("site_id"),
        name: r.get("name"),
        enabled: r.get::<i64, _>("enabled") != 0,
        priority: r.get("priority"),
        match_method: r.get("match_method"),
        match_path: r.get("match_path"),
        action: r.get("action"),
        target: r.get("target"),
        status: r.get("status"),
        conditions: r.get("conditions"),
        rewrite: r.get("rewrite"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

const RULE_COLS: &str = "id, site_id, name, enabled, priority, match_method, match_path, action, target, status, conditions, rewrite, created_at, updated_at";

pub async fn list_rules(pool: &SqlitePool) -> AppResult<Vec<Rule>> {
    let rows = sqlx::query(&format!(
        "SELECT {RULE_COLS} FROM rules ORDER BY priority ASC, id DESC"
    ))
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(map_rule).collect())
}

pub async fn get_rule(pool: &SqlitePool, id: i64) -> AppResult<Option<Rule>> {
    let row = sqlx::query(&format!("SELECT {RULE_COLS} FROM rules WHERE id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(map_rule))
}

pub async fn create_rule(pool: &SqlitePool, input: &RuleInput) -> AppResult<Rule> {
    validate_rule(input)?;
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO rules(site_id, name, enabled, priority, match_method, match_path, action, target, status, conditions, rewrite, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(input.site_id)
    .bind(input.name.trim())
    .bind(input.enabled as i64)
    .bind(input.priority)
    .bind(input.match_method.trim())
    .bind(input.match_path.trim())
    .bind(&input.action)
    .bind(&input.target)
    .bind(input.status)
    .bind(&input.conditions)
    .bind(&input.rewrite)
    .bind(ts)
    .bind(ts)
    .execute(pool)
    .await?;
    let id = res.last_insert_rowid();
    get_rule(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("规则创建后读不到".into()))
}

pub async fn update_rule(pool: &SqlitePool, id: i64, input: &RuleInput) -> AppResult<Rule> {
    validate_rule(input)?;
    let res = sqlx::query(
        "UPDATE rules SET site_id=?, name=?, enabled=?, priority=?, match_method=?, match_path=?, action=?, target=?, status=?, conditions=?, rewrite=?, updated_at=? WHERE id=?",
    )
    .bind(input.site_id)
    .bind(input.name.trim())
    .bind(input.enabled as i64)
    .bind(input.priority)
    .bind(input.match_method.trim())
    .bind(input.match_path.trim())
    .bind(&input.action)
    .bind(&input.target)
    .bind(input.status)
    .bind(&input.conditions)
    .bind(&input.rewrite)
    .bind(now())
    .bind(id)
    .execute(pool)
    .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("规则 {id} 不存在")));
    }
    get_rule(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("规则更新后读不到".into()))
}

pub async fn delete_rule(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let res = sqlx::query("DELETE FROM rules WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("规则 {id} 不存在")));
    }
    Ok(())
}

/// 按给定顺序重排规则：priority = (位置+1) × 10，整体放在一个事务里。
/// 拖拽排序只改顺序，不改规则内容；任何 id 不存在就整体回滚。
pub async fn reorder_rules(pool: &SqlitePool, ids: &[i64]) -> AppResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let ts = now();
    let mut tx = pool.begin().await?;
    for (index, id) in ids.iter().enumerate() {
        let priority = (index as i64 + 1) * 10;
        let res = sqlx::query("UPDATE rules SET priority = ?, updated_at = ? WHERE id = ?")
            .bind(priority)
            .bind(ts)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!("规则 {id} 不存在")));
        }
    }
    tx.commit().await?;
    Ok(())
}

fn validate_rule(input: &RuleInput) -> AppResult<()> {
    if input.name.trim().is_empty() {
        return Err(AppError::BadRequest("规则名称不能为空".into()));
    }
    if !matches!(
        input.action.as_str(),
        "block" | "redirect" | "mock" | "proxy"
    ) {
        return Err(AppError::BadRequest(
            "action 只能是 block / redirect / mock / proxy".into(),
        ));
    }
    if input.action == "redirect" && input.target.trim().is_empty() {
        return Err(AppError::BadRequest("redirect 需要填写目标地址".into()));
    }
    Ok(())
}

// ── 封禁 ──────────────────────────────────────────────────────

fn map_ban(r: &SqliteRow) -> Ban {
    Ban {
        id: r.get("id"),
        target: r.get("target"),
        reason: r.get("reason"),
        source: r.get("source"),
        method: r.get("method"),
        hits: r.get("hits"),
        created_at: r.get("created_at"),
        expires_at: r.get("expires_at"),
    }
}

const BAN_COLS: &str = "id, target, reason, source, method, hits, created_at, expires_at";

/// 有效封禁（未过期），按创建时间倒序。
pub async fn list_active_bans(pool: &SqlitePool) -> AppResult<Vec<Ban>> {
    let ts = now();
    let rows = sqlx::query(&format!(
        "SELECT {BAN_COLS} FROM bans WHERE expires_at IS NULL OR expires_at > ? ORDER BY id DESC"
    ))
    .bind(ts)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(map_ban).collect())
}

pub async fn get_ban_by_target(pool: &SqlitePool, target: &str) -> AppResult<Option<Ban>> {
    let row = sqlx::query(&format!("SELECT {BAN_COLS} FROM bans WHERE target = ?"))
        .bind(target)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(map_ban))
}

/// 写入封禁；同目标覆盖（更新原因 / 方式 / 过期时间）。
pub async fn upsert_ban(pool: &SqlitePool, target: &str, input: &BanInput) -> AppResult<Ban> {
    let ttl = input.ttl_secs.unwrap_or(0);
    let expires_at = if ttl > 0 { Some(now() + ttl) } else { None };
    sqlx::query(
        "INSERT INTO bans(target, reason, source, method, created_at, expires_at) VALUES(?, ?, 'manual', ?, ?, ?)
         ON CONFLICT(target) DO UPDATE SET reason=excluded.reason, method=excluded.method, expires_at=excluded.expires_at",
    )
    .bind(target)
    .bind(&input.reason)
    .bind(&input.method)
    .bind(now())
    .bind(expires_at)
    .execute(pool)
    .await?;
    get_ban_by_target(pool, target)
        .await?
        .ok_or_else(|| AppError::Internal("封禁写入后读不到".into()))
}

pub async fn delete_ban(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let res = sqlx::query("DELETE FROM bans WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("封禁 {id} 不存在")));
    }
    Ok(())
}

pub async fn sweep_expired_bans(pool: &SqlitePool) -> AppResult<u64> {
    let res = sqlx::query("DELETE FROM bans WHERE expires_at IS NOT NULL AND expires_at <= ?")
        .bind(now())
        .execute(pool)
        .await?;
    Ok(res.rows_affected())
}

// ── 证书 ──────────────────────────────────────────────────────

fn map_cert(r: &SqliteRow) -> Cert {
    Cert {
        id: r.get("id"),
        domain: r.get("domain"),
        alt_names: json_vec(&r.get::<String, _>("alt_names")),
        expires_at: r.get("expires_at"),
        created_at: r.get("created_at"),
    }
}

pub async fn list_certs(pool: &SqlitePool) -> AppResult<Vec<Cert>> {
    let rows = sqlx::query(
        "SELECT id, domain, alt_names, expires_at, created_at FROM certs ORDER BY id DESC",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(map_cert).collect())
}

#[derive(Debug, Clone)]
pub struct AcmeRenewalConfig {
    pub domain: String,
    pub email: String,
    pub directory_url: String,
    pub cert_id: i64,
    pub attempts: i64,
}

pub async fn save_acme_certificate(
    pool: &SqlitePool,
    keys: &crate::crypto::Keyring,
    renewal: &AcmeRenewalConfig,
    cert_pem: &str,
    key_pem: &str,
    expires_at: i64,
) -> AppResult<Cert> {
    let mut tx = pool.begin().await?;
    let existing: Option<i64> =
        sqlx::query_scalar("SELECT cert_id FROM acme_renewals WHERE domain = ?")
            .bind(&renewal.domain)
            .fetch_optional(&mut *tx)
            .await?;
    let cert_id = if let Some(id) = existing {
        sqlx::query(
            "UPDATE certs SET alt_names = '[]', cert_pem = ?, key_pem = ?, expires_at = ?, created_at = ?
             WHERE id = ?",
        )
        .bind(cert_pem)
        .bind(keys.encrypt(key_pem))
        .bind(expires_at)
        .bind(now())
        .bind(id)
        .execute(&mut *tx)
        .await?;
        id
    } else {
        sqlx::query(
            "INSERT INTO certs(domain, alt_names, cert_pem, key_pem, expires_at, created_at)
             VALUES(?, '[]', ?, ?, ?, ?) RETURNING id",
        )
        .bind(&renewal.domain)
        .bind(cert_pem)
        .bind(keys.encrypt(key_pem))
        .bind(expires_at)
        .bind(now())
        .fetch_one(&mut *tx)
        .await?
        .get("id")
    };
    sqlx::query(
        "INSERT INTO acme_renewals(domain, email, directory_url, cert_id, state, message, attempts, retry_at, updated_at)
         VALUES(?, ?, ?, ?, 'ok', '证书有效，等待自动续期窗口', 0, NULL, ?)
         ON CONFLICT(domain) DO UPDATE SET
           email = excluded.email, directory_url = excluded.directory_url,
           cert_id = excluded.cert_id, state = 'ok',
           message = '证书有效，等待自动续期窗口', attempts = 0,
           retry_at = NULL, updated_at = excluded.updated_at",
    )
    .bind(&renewal.domain)
    .bind(&renewal.email)
    .bind(&renewal.directory_url)
    .bind(cert_id)
    .bind(now())
    .execute(&mut *tx)
    .await?;
    let row =
        sqlx::query("SELECT id, domain, alt_names, expires_at, created_at FROM certs WHERE id = ?")
            .bind(cert_id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(map_cert(&row))
}

pub async fn due_acme_renewals(
    pool: &SqlitePool,
    before: i64,
    now: i64,
) -> AppResult<Vec<AcmeRenewalConfig>> {
    let rows = sqlx::query(
        "SELECT r.domain, r.email, r.directory_url, r.cert_id, r.attempts
         FROM acme_renewals r
         JOIN certs c ON c.id = r.cert_id
         WHERE c.expires_at IS NOT NULL AND c.expires_at <= ?
           AND (r.retry_at IS NULL OR r.retry_at <= ?)
           AND r.state != 'running'
         ORDER BY c.expires_at, r.domain",
    )
    .bind(before)
    .bind(now)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| AcmeRenewalConfig {
            domain: r.get("domain"),
            email: r.get("email"),
            directory_url: r.get("directory_url"),
            cert_id: r.get("cert_id"),
            attempts: r.get("attempts"),
        })
        .collect())
}

pub async fn fail_acme_renewal(
    pool: &SqlitePool,
    domain: &str,
    attempts: i64,
    retry_at: i64,
    message: &str,
) -> AppResult<()> {
    sqlx::query(
        "UPDATE acme_renewals SET state = 'failed', message = ?, attempts = ?,
         retry_at = ?, updated_at = ? WHERE domain = ?",
    )
    .bind(message)
    .bind(attempts)
    .bind(retry_at)
    .bind(now())
    .bind(domain)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn mark_acme_renewal_running(pool: &SqlitePool, domain: &str) -> AppResult<()> {
    sqlx::query(
        "UPDATE acme_renewals SET state = 'running', message = '自动续期正在运行',
         updated_at = ? WHERE domain = ?",
    )
    .bind(now())
    .bind(domain)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn recover_interrupted_acme_renewals(pool: &SqlitePool) -> AppResult<u64> {
    let result = sqlx::query(
        "UPDATE acme_renewals SET state = 'failed',
         message = '服务重启时续期任务中断；已安排重试',
         retry_at = ?, updated_at = ? WHERE state = 'running'",
    )
    .bind(now())
    .bind(now())
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

pub async fn list_acme_renewals(pool: &SqlitePool) -> AppResult<Vec<crate::models::AcmeRenewal>> {
    let rows = sqlx::query(
        "SELECT r.domain, r.state, r.message, r.attempts, r.retry_at,
                c.expires_at, r.updated_at
         FROM acme_renewals r
         JOIN certs c ON c.id = r.cert_id
         ORDER BY r.domain",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| crate::models::AcmeRenewal {
            domain: r.get("domain"),
            state: r.get("state"),
            message: r.get("message"),
            attempts: r.get("attempts"),
            retry_at: r.get("retry_at"),
            expires_at: r.get("expires_at"),
            updated_at: r.get("updated_at"),
        })
        .collect())
}

pub async fn remove_acme_renewal_for_cert(pool: &SqlitePool, cert_id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM acme_renewals WHERE cert_id = ?")
        .bind(cert_id)
        .execute(pool)
        .await?;
    Ok(())
}

pub struct CertPem {
    pub domain: String,
    pub cert_pem: String,
    pub key_pem: String,
}

pub async fn list_cert_pems(
    pool: &SqlitePool,
    keys: &crate::crypto::Keyring,
) -> AppResult<Vec<CertPem>> {
    let rows = sqlx::query("SELECT domain, cert_pem, key_pem FROM certs ORDER BY id")
        .fetch_all(pool)
        .await?;
    Ok(rows
        .iter()
        .map(|r| CertPem {
            domain: r.get("domain"),
            cert_pem: r.get("cert_pem"),
            key_pem: keys.decrypt(&r.get::<String, _>("key_pem")),
        })
        .collect())
}

pub async fn insert_cert(
    pool: &SqlitePool,
    keys: &crate::crypto::Keyring,
    domain: &str,
    alt_names: &[String],
    cert_pem: &str,
    key_pem: &str,
    expires_at: Option<i64>,
) -> AppResult<Cert> {
    let res = sqlx::query("INSERT INTO certs(domain, alt_names, cert_pem, key_pem, expires_at, created_at) VALUES(?, ?, ?, ?, ?, ?)")
        .bind(domain)
        .bind(serde_json::to_string(alt_names)?)
        .bind(cert_pem)
        .bind(keys.encrypt(key_pem))
        .bind(expires_at)
        .bind(now())
        .execute(pool)
        .await?;
    let id = res.last_insert_rowid();
    let row =
        sqlx::query("SELECT id, domain, alt_names, expires_at, created_at FROM certs WHERE id = ?")
            .bind(id)
            .fetch_one(pool)
            .await?;
    Ok(map_cert(&row))
}

/// 把历史明文私钥就地加密；`enc:v1:` 开头的行跳过。
pub async fn encrypt_legacy_cert_keys(
    pool: &SqlitePool,
    keys: &crate::crypto::Keyring,
) -> AppResult<usize> {
    let rows = sqlx::query("SELECT id, key_pem FROM certs WHERE key_pem NOT LIKE 'enc:v1:%'")
        .fetch_all(pool)
        .await?;
    let mut count = 0;
    for row in rows {
        let id: i64 = row.get("id");
        let plain: String = row.get("key_pem");
        if plain.trim().is_empty() {
            continue;
        }
        sqlx::query("UPDATE certs SET key_pem = ? WHERE id = ?")
            .bind(keys.encrypt(&plain))
            .bind(id)
            .execute(pool)
            .await?;
        count += 1;
    }
    Ok(count)
}

pub async fn delete_cert(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let res = sqlx::query("DELETE FROM certs WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("证书 {id} 不存在")));
    }
    Ok(())
}

// ── 流量 ──────────────────────────────────────────────────────

pub struct TrafficInsert {
    pub ts: i64,
    pub ip: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub query: String,
    pub status: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub duration_ms: i64,
    pub site_id: Option<i64>,
    pub blocked: bool,
    pub ua: String,
    pub rule_id: Option<i64>,
    pub ws: bool,
    pub proxy_addr: String,
    pub tls_version: String,
    pub cache_status: String,
    pub compressed: String,
    pub upstream_ms: i64,
    pub trace_id: String,
    pub replayed_from: Option<i64>,
    /// ISO-3166 alpha-2；空 = unknown
    pub country: String,
    /// 自治系统号；0 = unknown
    pub asn: i64,
    /// 爬虫评分 0–100
    pub bot_score: i64,
}

pub async fn insert_traffic_log(pool: &SqlitePool, e: &TrafficInsert) -> AppResult<i64> {
    let res = sqlx::query(
        "INSERT INTO traffic_logs(ts, ip, method, host, path, query, status, bytes_in, bytes_out, duration_ms, site_id, blocked, ua, rule_id, ws, proxy_addr, tls_version, cache_status, compressed, upstream_ms, trace_id, replayed_from, country, asn, bot_score)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(e.ts)
    .bind(&e.ip)
    .bind(&e.method)
    .bind(&e.host)
    .bind(&e.path)
    .bind(&e.query)
    .bind(e.status)
    .bind(e.bytes_in)
    .bind(e.bytes_out)
    .bind(e.duration_ms)
    .bind(e.site_id)
    .bind(e.blocked as i64)
    .bind(&e.ua)
    .bind(e.rule_id)
    .bind(e.ws as i64)
    .bind(&e.proxy_addr)
    .bind(&e.tls_version)
    .bind(&e.cache_status)
    .bind(&e.compressed)
    .bind(e.upstream_ms)
    .bind(&e.trace_id)
    .bind(e.replayed_from)
    .bind(&e.country)
    .bind(e.asn)
    .bind(e.bot_score)
    .execute(pool)
    .await?;
    Ok(res.last_insert_rowid())
}

/// 证据层写入（只在采样命中时调用；`traffic_detail` 与摘要一一对应）。
pub struct DetailInsert<'a> {
    pub traffic_id: i64,
    /// 地理与评分分项（JSON）
    pub geo: &'a str,
    pub req_headers: &'a str,
    pub resp_headers: &'a str,
    pub resp_body: &'a str,
    pub timings: &'a str,
    pub rule_trace: &'a str,
    pub req_body: &'a str,
    pub req_body_captured: bool,
}

pub async fn insert_traffic_detail(pool: &SqlitePool, d: &DetailInsert<'_>) -> AppResult<()> {
    sqlx::query(
        "INSERT OR REPLACE INTO traffic_detail(traffic_id, req_headers, resp_headers, resp_body, timings, rule_trace, req_body, req_body_captured, created_at, geo)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(d.traffic_id)
    .bind(d.req_headers)
    .bind(d.resp_headers)
    .bind(d.resp_body)
    .bind(d.timings)
    .bind(d.rule_trace)
    .bind(d.req_body)
    .bind(d.req_body_captured as i64)
    .bind(now())
    .bind(d.geo)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn get_traffic_detail(pool: &SqlitePool, id: i64) -> AppResult<Option<TrafficDetail>> {
    let row = sqlx::query(
        "SELECT traffic_id, req_headers, resp_headers, resp_body, timings, rule_trace, req_body, req_body_captured, created_at, geo
         FROM traffic_detail WHERE traffic_id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?;
    Ok(row.as_ref().map(|r| TrafficDetail {
        traffic_id: r.get("traffic_id"),
        req_headers: r.get("req_headers"),
        resp_headers: r.get("resp_headers"),
        resp_body: r.get("resp_body"),
        timings: r.get("timings"),
        rule_trace: r.get("rule_trace"),
        req_body: r.get("req_body"),
        req_body_captured: r.get::<i64, _>("req_body_captured") != 0,
        created_at: r.get("created_at"),
        geo: r.get("geo"),
    }))
}

pub async fn add_traffic_agg(
    pool: &SqlitePool,
    minute: i64,
    site_id: i64,
    status_class: i64,
    bytes_in: i64,
    bytes_out: i64,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO traffic_agg(minute, site_id, status_class, requests, bytes_in, bytes_out) VALUES(?, ?, ?, 1, ?, ?)
         ON CONFLICT(minute, site_id, status_class) DO UPDATE SET
           requests = requests + 1, bytes_in = bytes_in + excluded.bytes_in, bytes_out = bytes_out + excluded.bytes_out",
    )
    .bind(minute)
    .bind(site_id)
    .bind(status_class)
    .bind(bytes_in)
    .bind(bytes_out)
    .execute(pool)
    .await?;
    Ok(())
}

/// SQLite 忙等超时次数（database is locked）；只增不减，给概览曲线用。
pub static DB_BUSY: AtomicU64 = AtomicU64::new(0);

pub fn note_db_busy() {
    DB_BUSY.fetch_add(1, Ordering::Relaxed);
}

pub fn db_busy() -> u64 {
    DB_BUSY.load(Ordering::Relaxed)
}

pub struct TrafficFilter {
    pub since: i64,
    pub limit: i64,
    pub status: Option<i64>,
    pub host: Option<String>,
    pub ip: Option<String>,
    pub path: Option<String>,
    pub site_id: Option<i64>,
}

pub async fn list_traffic_logs(pool: &SqlitePool, f: &TrafficFilter) -> AppResult<Vec<TrafficLog>> {
    let mut sql = String::from(
        "SELECT id, ts, ip, method, host, path, query, status, bytes_in, bytes_out, duration_ms, site_id, blocked, ua, rule_id, ws, proxy_addr, tls_version, cache_status, compressed, upstream_ms, trace_id, replayed_from, country, asn, bot_score FROM traffic_logs WHERE ts >= ?",
    );
    if f.status.is_some() {
        sql.push_str(" AND status = ?");
    }
    if f.host.is_some() {
        sql.push_str(" AND host LIKE ?");
    }
    if f.ip.is_some() {
        sql.push_str(" AND ip LIKE ?");
    }
    if f.path.is_some() {
        sql.push_str(" AND path LIKE ?");
    }
    if f.site_id.is_some() {
        sql.push_str(" AND site_id = ?");
    }
    sql.push_str(" ORDER BY id DESC LIMIT ?");

    let mut q = sqlx::query(&sql).bind(f.since);
    if let Some(s) = f.status {
        q = q.bind(s);
    }
    if let Some(h) = &f.host {
        q = q.bind(format!("%{h}%"));
    }
    if let Some(ip) = &f.ip {
        q = q.bind(format!("%{ip}%"));
    }
    if let Some(p) = &f.path {
        q = q.bind(format!("%{p}%"));
    }
    if let Some(site) = f.site_id {
        q = q.bind(site);
    }
    q = q.bind(f.limit.clamp(1, 500));
    let rows = q.fetch_all(pool).await?;
    Ok(rows
        .iter()
        .map(|r| TrafficLog {
            id: r.get("id"),
            ts: r.get("ts"),
            ip: r.get("ip"),
            method: r.get("method"),
            host: r.get("host"),
            path: r.get("path"),
            query: r.get("query"),
            status: r.get("status"),
            bytes_in: r.get("bytes_in"),
            bytes_out: r.get("bytes_out"),
            duration_ms: r.get("duration_ms"),
            site_id: r.get("site_id"),
            blocked: r.get::<i64, _>("blocked") != 0,
            ua: r.get("ua"),
            rule_id: r.get("rule_id"),
            ws: r.get::<i64, _>("ws") != 0,
            proxy_addr: r.get("proxy_addr"),
            tls_version: r.get("tls_version"),
            cache_status: r.get("cache_status"),
            compressed: r.get("compressed"),
            upstream_ms: r.get("upstream_ms"),
            trace_id: r.get("trace_id"),
            replayed_from: r.get("replayed_from"),
            country: r.get("country"),
            asn: r.get("asn"),
            bot_score: r.get("bot_score"),
        })
        .collect())
}

/// 按 id 取一条流量摘要（回放要按原请求重建）。
pub async fn get_traffic_log(pool: &SqlitePool, id: i64) -> AppResult<Option<TrafficLog>> {
    let row = sqlx::query(
        "SELECT id, ts, ip, method, host, path, query, status, bytes_in, bytes_out, duration_ms, site_id, blocked, ua, rule_id, ws, proxy_addr, tls_version, cache_status, compressed, upstream_ms, trace_id, replayed_from, country, asn, bot_score FROM traffic_logs WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?;
    Ok(row.as_ref().map(|r| TrafficLog {
        id: r.get("id"),
        ts: r.get("ts"),
        ip: r.get("ip"),
        method: r.get("method"),
        host: r.get("host"),
        path: r.get("path"),
        query: r.get("query"),
        status: r.get("status"),
        bytes_in: r.get("bytes_in"),
        bytes_out: r.get("bytes_out"),
        duration_ms: r.get("duration_ms"),
        site_id: r.get("site_id"),
        blocked: r.get::<i64, _>("blocked") != 0,
        ua: r.get("ua"),
        rule_id: r.get("rule_id"),
        ws: r.get::<i64, _>("ws") != 0,
        proxy_addr: r.get("proxy_addr"),
        tls_version: r.get("tls_version"),
        cache_status: r.get("cache_status"),
        compressed: r.get("compressed"),
        upstream_ms: r.get("upstream_ms"),
        trace_id: r.get("trace_id"),
        replayed_from: r.get("replayed_from"),
        country: r.get("country"),
        asn: r.get("asn"),
        bot_score: r.get("bot_score"),
    }))
}

/// 按客户端 IP 聚合的流量视角（P? 流量页「按 IP」）。
pub struct IpSummaryRow {
    pub ip: String,
    pub requests: i64,
    pub blocked: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub first_seen: i64,
    pub last_seen: i64,
    pub hosts: i64,
}

pub async fn list_ip_summaries(
    pool: &SqlitePool,
    since: i64,
    site_id: Option<i64>,
    limit: i64,
) -> AppResult<Vec<IpSummaryRow>> {
    let sql = match site_id {
        Some(_) => {
            "SELECT ip, COUNT(*) requests, SUM(blocked) blocked, SUM(bytes_in) bytes_in,
                    SUM(bytes_out) bytes_out, MIN(ts) first_seen, MAX(ts) last_seen,
                    COUNT(DISTINCT host) hosts
             FROM traffic_logs WHERE ts >= ? AND site_id = ?
             GROUP BY ip ORDER BY requests DESC, last_seen DESC LIMIT ?"
        }
        None => {
            "SELECT ip, COUNT(*) requests, SUM(blocked) blocked, SUM(bytes_in) bytes_in,
                    SUM(bytes_out) bytes_out, MIN(ts) first_seen, MAX(ts) last_seen,
                    COUNT(DISTINCT host) hosts
             FROM traffic_logs WHERE ts >= ?
             GROUP BY ip ORDER BY requests DESC, last_seen DESC LIMIT ?"
        }
    };
    let mut q = sqlx::query(sql).bind(since);
    if let Some(id) = site_id {
        q = q.bind(id);
    }
    let rows = q.bind(limit.clamp(1, 500)).fetch_all(pool).await?;
    Ok(rows
        .iter()
        .map(|r| IpSummaryRow {
            ip: r.get("ip"),
            requests: r.get("requests"),
            blocked: r.get("blocked"),
            bytes_in: r.get("bytes_in"),
            bytes_out: r.get("bytes_out"),
            first_seen: r.get("first_seen"),
            last_seen: r.get("last_seen"),
            hosts: r.get("hosts"),
        })
        .collect())
}

/// 最近 N 分钟的聚合统计。
pub async fn overview(pool: &SqlitePool, minutes: i64) -> AppResult<Overview> {
    let since = now() - minutes.max(1) * 60;
    let row = sqlx::query(
        "SELECT COALESCE(SUM(requests), 0) AS requests,
                COALESCE(SUM(CASE WHEN status_class IN (4,5) THEN requests ELSE 0 END), 0) AS errors,
                COALESCE(SUM(bytes_in), 0) AS bytes_in,
                COALESCE(SUM(bytes_out), 0) AS bytes_out
         FROM traffic_agg WHERE minute >= ?",
    )
    .bind(since / 60)
    .fetch_one(pool)
    .await?;
    let blocked: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM traffic_logs WHERE ts >= ? AND blocked = 1")
            .bind(since)
            .fetch_one(pool)
            .await?;
    let active_sites: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sites WHERE enabled = 1")
        .fetch_one(pool)
        .await?;
    let active_rules: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM rules WHERE enabled = 1")
        .fetch_one(pool)
        .await?;
    let active_bans: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM bans WHERE expires_at IS NULL OR expires_at > ?")
            .bind(now())
            .fetch_one(pool)
            .await?;
    Ok(Overview {
        minutes,
        requests: row.get("requests"),
        blocked,
        errors: row.get("errors"),
        bytes_in: row.get("bytes_in"),
        bytes_out: row.get("bytes_out"),
        active_sites,
        active_rules,
        active_bans,
        cache_entries: 0, // 由 admin 层用运行期状态填充
        uptime_secs: 0,   // 同上
    })
}

/// 清理超过保留天数的明细与聚合。
pub async fn prune_traffic(pool: &SqlitePool, retention_days: i64) -> AppResult<()> {
    let cutoff = now() - retention_days.max(1) * 86400;
    sqlx::query("DELETE FROM traffic_logs WHERE ts < ?")
        .bind(cutoff)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM traffic_agg WHERE minute < ?")
        .bind(cutoff / 60)
        .execute(pool)
        .await?;
    Ok(())
}

// ── Pages ─────────────────────────────────────────────────────

fn map_page(r: &SqliteRow) -> Page {
    Page {
        id: r.get("id"),
        domain: r.get("domain"),
        dir: r.get("dir"),
        spa: r.get::<i64, _>("spa") != 0,
        enabled: r.get::<i64, _>("enabled") != 0,
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
        site_id: r.get("site_id"),
        // ready 由 admin 层按文件系统实际情况填（这里先给 false，避免谎报）
        ready: false,
    }
}

const PAGE_COLS: &str = "id, domain, dir, spa, enabled, created_at, updated_at, site_id";

pub async fn list_pages(pool: &SqlitePool) -> AppResult<Vec<Page>> {
    let rows = sqlx::query(&format!("SELECT {PAGE_COLS} FROM pages ORDER BY id DESC"))
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(map_page).collect())
}

pub async fn get_page(pool: &SqlitePool, id: i64) -> AppResult<Option<Page>> {
    let row = sqlx::query(&format!("SELECT {PAGE_COLS} FROM pages WHERE id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(map_page))
}

/// 域名规范化：小写、去尾点、拒绝端口/协议/路径。
pub fn normalize_domain(raw: &str) -> Result<String, String> {
    let raw = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if raw.is_empty() {
        return Err("域名不能为空".into());
    }
    if raw.len() > 253 {
        return Err("域名过长".into());
    }
    if raw.contains('/') || raw.contains(':') || raw.contains(' ') {
        return Err("域名只能是主机名：不要带协议、端口或路径".into());
    }
    for label in raw.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err("域名包含空段或过长的段".into());
        }
        if !label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("域名只能包含字母、数字、- 与 _".into());
        }
    }
    Ok(raw)
}

pub async fn create_page(pool: &SqlitePool, input: &PageInput) -> AppResult<Page> {
    let (domain, dir) = validate_page(input)?;
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO pages(domain, dir, spa, enabled, created_at, updated_at, site_id) VALUES(?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&domain)
    .bind(&dir)
    .bind(input.spa as i64)
    .bind(input.enabled as i64)
    .bind(ts)
    .bind(ts)
    .bind(input.site_id)
    .execute(pool)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.message().contains("UNIQUE") => {
            AppError::Conflict(format!("域名 `{domain}` 已经绑定到一个 Page"))
        }
        other => other.into(),
    })?;
    get_page(pool, res.last_insert_rowid())
        .await?
        .ok_or_else(|| AppError::Internal("Page 创建后读不到".into()))
}

pub async fn update_page(pool: &SqlitePool, id: i64, input: &PageInput) -> AppResult<Page> {
    let (domain, dir) = validate_page(input)?;
    let res = sqlx::query(
        "UPDATE pages SET domain=?, dir=?, spa=?, enabled=?, updated_at=?, site_id=? WHERE id=?",
    )
    .bind(&domain)
    .bind(&dir)
    .bind(input.spa as i64)
    .bind(input.enabled as i64)
    .bind(now())
    .bind(input.site_id)
    .bind(id)
    .execute(pool)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.message().contains("UNIQUE") => {
            AppError::Conflict(format!("域名 `{domain}` 已经绑定到一个 Page"))
        }
        other => other.into(),
    })?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("Page {id} 不存在")));
    }
    get_page(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("Page 更新后读不到".into()))
}

pub async fn delete_page(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let res = sqlx::query("DELETE FROM pages WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("Page {id} 不存在")));
    }
    Ok(())
}

fn validate_page(input: &PageInput) -> AppResult<(String, String)> {
    let domain = normalize_domain(&input.domain)
        .map_err(|e| AppError::invalid("domain", "invalid_domain", e))?;
    let dir = input.dir.trim().trim_matches('/').to_string();
    if !dir.is_empty() {
        crate::files::safe_rel(&dir).map_err(|e| AppError::invalid("dir", "invalid_dir", e))?;
    }
    Ok((domain, dir))
}

// ── GeoIP 缓存 ────────────────────────────────────────────────

pub async fn list_geo_cache(
    pool: &SqlitePool,
) -> AppResult<Vec<(String, crate::geo::GeoInfo, i64)>> {
    let rows = sqlx::query("SELECT ip, country, asn, asn_org, updated_at FROM geo_cache")
        .fetch_all(pool)
        .await?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                r.get::<String, _>("ip"),
                crate::geo::GeoInfo {
                    country: r.get("country"),
                    asn: r.get("asn"),
                    asn_org: r.get("asn_org"),
                },
                r.get("updated_at"),
            )
        })
        .collect())
}

pub async fn upsert_geo_cache(
    pool: &SqlitePool,
    ip: &str,
    info: &crate::geo::GeoInfo,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO geo_cache(ip, country, asn, asn_org, source, updated_at) VALUES(?, ?, ?, ?, 'mmdb', ?)
         ON CONFLICT(ip) DO UPDATE SET country=excluded.country, asn=excluded.asn,
           asn_org=excluded.asn_org, source=excluded.source, updated_at=excluded.updated_at",
    )
    .bind(ip)
    .bind(&info.country)
    .bind(info.asn)
    .bind(&info.asn_org)
    .bind(now())
    .execute(pool)
    .await?;
    Ok(())
}

/// 清理超过 TTL 的缓存行；unknown 从不写库，所以这里删掉的就是过期事实。
pub async fn prune_geo_cache(pool: &SqlitePool, ttl_secs: i64) -> AppResult<u64> {
    let res = sqlx::query("DELETE FROM geo_cache WHERE updated_at < ?")
        .bind(now() - ttl_secs)
        .execute(pool)
        .await?;
    Ok(res.rows_affected())
}

// ── 设置 ──────────────────────────────────────────────────────

pub async fn get_setting(pool: &SqlitePool, key: &str) -> AppResult<Option<Value>> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await?;
    Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
}

pub async fn set_setting(pool: &SqlitePool, key: &str, value: &Value) -> AppResult<()> {
    sqlx::query("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(serde_json::to_string(value)?)
        .execute(pool)
        .await?;
    Ok(())
}

// ── 运行期配置（P1.1）────────────────────────────────────────

/// 读取库里保存的运行期参数（键 → JSON 标量）；坏行跳过，不阻塞启动。
pub async fn load_runtime_cfg(pool: &SqlitePool) -> AppResult<serde_json::Map<String, Value>> {
    let rows = sqlx::query("SELECT key, value FROM runtime_cfg")
        .fetch_all(pool)
        .await?;
    let mut out = serde_json::Map::new();
    for r in rows.iter() {
        let key: String = r.get("key");
        let raw: String = r.get("value");
        match serde_json::from_str::<Value>(&raw) {
            Ok(v) => {
                out.insert(key, v);
            }
            Err(e) => tracing::warn!("runtime_cfg.{key} 不是合法 JSON，已忽略：{e}"),
        }
    }
    Ok(out)
}

/// 只写发生变化的键（一个事务里 upsert），`updated_at` 随写入刷新。
pub async fn save_runtime_cfg(pool: &SqlitePool, entries: &[(String, Value)]) -> AppResult<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let ts = now();
    let mut tx = pool.begin().await?;
    for (key, value) in entries {
        sqlx::query(
            "INSERT INTO runtime_cfg(key, value, updated_at) VALUES(?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(serde_json::to_string(value)?)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Under Attack 白名单（kind, value）：ip 存网段，path 存路径前缀。
pub async fn list_attack_whitelist(pool: &SqlitePool) -> AppResult<Vec<(String, String)>> {
    let rows = sqlx::query("SELECT kind, value FROM attack_whitelist ORDER BY id")
        .fetch_all(pool)
        .await?;
    Ok(rows
        .iter()
        .map(|r| (r.get::<String, _>("kind"), r.get::<String, _>("value")))
        .collect())
}

/// 整表替换：白名单是「一组」而不是增量，逐条 diff 只会制造中间态。
pub async fn replace_attack_whitelist(
    pool: &SqlitePool,
    entries: &[(String, String)],
) -> AppResult<()> {
    let ts = now();
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM attack_whitelist")
        .execute(&mut *tx)
        .await?;
    for (kind, value) in entries {
        sqlx::query(
            "INSERT OR IGNORE INTO attack_whitelist(kind, value, created_at) VALUES(?, ?, ?)",
        )
        .bind(kind)
        .bind(value)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

// ── 账号 ──────────────────────────────────────────────────────

fn map_user(r: &SqliteRow) -> User {
    User {
        id: r.get("id"),
        username: r.get("username"),
        role: r.get("role"),
        created_at: r.get("created_at"),
        avatar: r.get("avatar"),
    }
}

pub async fn list_users(pool: &SqlitePool) -> AppResult<Vec<User>> {
    let rows = sqlx::query("SELECT id, username, role, created_at, avatar FROM users ORDER BY id")
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(map_user).collect())
}

pub async fn get_user(pool: &SqlitePool, id: i64) -> AppResult<Option<User>> {
    let row = sqlx::query("SELECT id, username, role, created_at, avatar FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(map_user))
}

pub async fn create_user(
    pool: &SqlitePool,
    username: &str,
    password_hash: &str,
    role: &str,
) -> AppResult<User> {
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO users(username, password_hash, created_at, role) VALUES(?, ?, ?, ?) RETURNING id",
    )
    .bind(username)
    .bind(password_hash)
    .bind(now())
    .bind(role)
    .fetch_one(pool)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.message().contains("UNIQUE") => {
            AppError::Conflict(format!("用户名 `{username}` 已存在"))
        }
        other => other.into(),
    })?;
    get_user(pool, id)
        .await?
        .ok_or_else(|| AppError::Internal("新建账号读回失败".into()))
}

pub async fn update_user(
    pool: &SqlitePool,
    id: i64,
    password_hash: Option<&str>,
    role: Option<&str>,
) -> AppResult<()> {
    if let Some(hash) = password_hash {
        sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
            .bind(hash)
            .bind(id)
            .execute(pool)
            .await?;
    }
    if let Some(role) = role {
        sqlx::query("UPDATE users SET role = ? WHERE id = ?")
            .bind(role)
            .bind(id)
            .execute(pool)
            .await?;
    }
    Ok(())
}

pub async fn delete_user(pool: &SqlitePool, id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn count_admins(pool: &SqlitePool) -> AppResult<i64> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin'")
        .fetch_one(pool)
        .await?;
    Ok(n)
}

// ── API Key ───────────────────────────────────────────────────

fn map_api_key(r: &SqliteRow) -> ApiKey {
    ApiKey {
        id: r.get("id"),
        name: r.get("name"),
        prefix: r.get("prefix"),
        scopes: json_vec(&r.get::<String, _>("scopes")),
        enabled: r.get::<i64, _>("enabled") != 0,
        expires_at: r.get("expires_at"),
        last_used_at: r.get("last_used_at"),
        created_at: r.get("created_at"),
    }
}

const API_KEY_COLS: &str =
    "id, name, prefix, scopes, enabled, expires_at, last_used_at, created_at";

pub async fn list_api_keys(pool: &SqlitePool) -> AppResult<Vec<ApiKey>> {
    let rows = sqlx::query(&format!(
        "SELECT {API_KEY_COLS} FROM api_keys ORDER BY id DESC"
    ))
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(map_api_key).collect())
}

pub async fn create_api_key(
    pool: &SqlitePool,
    name: &str,
    prefix: &str,
    key_hash: &str,
    scopes: &[String],
    expires_at: Option<i64>,
) -> AppResult<ApiKey> {
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO api_keys(name, prefix, key_hash, scopes, enabled, expires_at, created_at)
         VALUES(?, ?, ?, ?, 1, ?, ?) RETURNING id",
    )
    .bind(name)
    .bind(prefix)
    .bind(key_hash)
    .bind(serde_json::to_string(scopes).unwrap_or_else(|_| "[]".into()))
    .bind(expires_at)
    .bind(now())
    .fetch_one(pool)
    .await?;
    let row = sqlx::query(&format!("SELECT {API_KEY_COLS} FROM api_keys WHERE id = ?"))
        .bind(id)
        .fetch_one(pool)
        .await?;
    Ok(map_api_key(&row))
}

pub async fn delete_api_key(pool: &SqlitePool, id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM api_keys WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 头像：只存 data URL，读回时随 /api/auth/me 一起返回。
pub async fn set_avatar(pool: &SqlitePool, user_id: i64, avatar: &str) -> AppResult<()> {
    sqlx::query("UPDATE users SET avatar = ? WHERE id = ?")
        .bind(avatar)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn get_avatar(pool: &SqlitePool, user_id: i64) -> AppResult<String> {
    let value: Option<String> = sqlx::query_scalar("SELECT avatar FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(value.unwrap_or_default())
}

/// 用明文 key 的哈希查有效密钥；顺便返回 scopes。
pub async fn find_api_key(pool: &SqlitePool, key_hash: &str) -> AppResult<Option<ApiKey>> {
    let row = sqlx::query(&format!(
        "SELECT {API_KEY_COLS} FROM api_keys WHERE key_hash = ? AND enabled = 1"
    ))
    .bind(key_hash)
    .fetch_optional(pool)
    .await?;
    Ok(row.as_ref().map(map_api_key))
}

pub async fn touch_api_key(pool: &SqlitePool, id: i64) -> AppResult<()> {
    sqlx::query("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
        .bind(now())
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}
