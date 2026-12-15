use crate::db::{
    gen_id, import_legacy, insert_ban, list_bans, list_whitelist, overlaps_whitelist, row_from_sql,
    sweep_expired, whitelist_cidrs, BanRow, BAN_COLS,
};
use rp_core::ban::source;
use rp_core::config::Config;
use rp_core::ipnet::{is_protected_ip, parse_target, IpKey};
use rp_core::rpc::RpcEvent;
use rp_core::time::now_secs;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::{json, Value};
use tokio::sync::broadcast;

pub fn p_str(params: &Value, key: &str) -> Option<String> {
    params.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

pub fn p_i64(params: &Value, key: &str) -> Option<i64> {
    params.get(key).and_then(|v| v.as_i64())
}

pub fn p_bool(params: &Value, key: &str) -> Option<bool> {
    params.get(key).and_then(|v| v.as_bool())
}

fn emit(tx: &broadcast::Sender<RpcEvent>, event: &str, payload: Value) {
    let _ = tx.send(RpcEvent { event: event.to_string(), payload });
}

/// 所有 RPC 方法的同步实现。单连接串行执行（SQLite 单写者），因此不需要额外加锁。
pub fn handle(conn: &Connection, cfg: &Config, tx: &broadcast::Sender<RpcEvent>, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "health" => {
            let bans: i64 = conn.query_row("SELECT COUNT(*) FROM ban", [], |r| r.get(0)).unwrap_or(0);
            let sites: i64 = conn.query_row("SELECT COUNT(*) FROM sites", [], |r| r.get(0)).unwrap_or(0);
            Ok(json!({
                "ok": true,
                "service": "sqlite",
                "db": cfg.db_path().display().to_string(),
                "bans": bans,
                "sites": sites,
            }))
        }
        "ban.add" => {
            let target_raw = p_str(params, "target").ok_or("缺少 target")?;
            let row = do_ban_add(conn, cfg, tx, &target_raw, params)?;
            Ok(row)
        }
        "ban.add_many" => {
            let targets: Vec<String> = params
                .get("targets")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            let mut added = Vec::new();
            let mut failed = Vec::new();
            for t in targets {
                match do_ban_add(conn, cfg, tx, &t, params) {
                    Ok(v) => added.push(v),
                    Err(e) => failed.push(json!({"target": t, "error": e})),
                }
            }
            Ok(json!({"added": added, "failed": failed}))
        }
        "ban.remove" => {
            let removed = if let Some(id) = p_str(params, "id") {
                conn.execute("DELETE FROM ban WHERE id = ?1", params![id]).map_err(|e| e.to_string())?
            } else if let Some(target) = p_str(params, "target") {
                conn.execute("DELETE FROM ban WHERE target = ?1", params![target]).map_err(|e| e.to_string())?
            } else {
                return Err("缺少 id 或 target".into());
            };
            if removed > 0 {
                emit(tx, "ban.changed", json!({"reason": "remove"}));
            }
            Ok(json!({"removed": removed}))
        }
        "ban.list" => {
            let active_only = p_bool(params, "active_only").unwrap_or(true);
            let rows = list_bans(conn, active_only)?;
            let now = now_secs();
            Ok(json!({"items": rows.iter().map(|r| r.to_json(now)).collect::<Vec<_>>()}))
        }
        "ban.check" => {
            let ip_str = p_str(params, "ip").ok_or("缺少 ip")?;
            let key = IpKey::parse(&ip_str).ok_or("非法 IP")?;
            let wl = whitelist_cidrs(conn);
            let ip = match key {
                IpKey::V4(v) => std::net::IpAddr::V4(std::net::Ipv4Addr::from(v)),
                IpKey::V6(v) => std::net::IpAddr::V6(std::net::Ipv6Addr::from(v)),
            };
            let whitelisted = rp_core::ban::WhitelistTable::build(&wl).contains(ip);
            let rows = list_bans(conn, true)?;
            let mut hit: Option<&BanRow> = None;
            for r in &rows {
                if r.v6 == key.is_v6() && key.raw() >= r.start && key.raw() <= r.end {
                    hit = Some(r);
                    break;
                }
            }
            let now = now_secs();
            Ok(json!({
                "ip": ip.to_string(),
                "banned": hit.is_some() && !whitelisted,
                "whitelisted": whitelisted,
                "matched": hit.map(|r| r.to_json(now)),
            }))
        }
        "ban.sweep" => {
            let expired = sweep_expired(conn)?;
            let retention = cfg.sqlite.traffic_log_retention_days.max(0);
            let deleted = if retention > 0 {
                conn.execute(
                    "DELETE FROM traffic_log WHERE ts < ?1",
                    params![now_secs() - retention.saturating_mul(86_400)],
                )
                .map_err(|e| e.to_string())?
            } else {
                0
            };
            if !expired.is_empty() {
                emit(tx, "ban.changed", json!({"reason": "sweep", "removed": expired.len()}));
            }
            Ok(json!({
                "removed": expired.len(),
                "logsRemoved": deleted,
                "targets": expired.iter().map(|r| r.target.clone()).collect::<Vec<_>>(),
            }))
        }
        "whitelist.list" => {
            let rows = list_whitelist(conn)?;
            Ok(json!({"items": rows.iter().map(|(t, n, c)| json!({"target": t, "note": n, "createdAt": c})).collect::<Vec<_>>()}))
        }
        "whitelist.add" => {
            let target_raw = p_str(params, "target").ok_or("缺少 target")?;
            let cidr = parse_target(&target_raw)?;
            let text = if target_raw.contains('-') { target_raw.trim().to_string() } else { cidr.to_text() };
            let note = p_str(params, "note").unwrap_or_default();
            conn.execute(
                "INSERT INTO whitelist(target,note,created_at) VALUES(?1,?2,?3)
                 ON CONFLICT(target) DO UPDATE SET note=excluded.note",
                params![text, note, now_secs()],
            )
            .map_err(|e| e.to_string())?;
            emit(tx, "ban.changed", json!({"reason": "whitelist"}));
            Ok(json!({"target": text}))
        }
        "whitelist.remove" => {
            let target = p_str(params, "target").ok_or("缺少 target")?;
            let n = conn.execute("DELETE FROM whitelist WHERE target = ?1", params![target]).map_err(|e| e.to_string())?;
            if n > 0 {
                emit(tx, "ban.changed", json!({"reason": "whitelist"}));
            }
            Ok(json!({"removed": n}))
        }
        "site.list" => Ok(json!({"items": site_list(conn)?})),
        "site.upsert" => {
            let row = site_upsert(conn, params)?;
            emit(tx, "config.changed", json!({"kind": "site"}));
            Ok(row)
        }
        "site.delete" => {
            let id = p_str(params, "id").ok_or("缺少 id")?;
            let n = conn.execute("DELETE FROM sites WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            if n > 0 {
                emit(tx, "config.changed", json!({"kind": "site"}));
            }
            Ok(json!({"removed": n}))
        }
        "rule.list" => Ok(json!({"items": rule_list(conn)?})),
        "rule.upsert" => {
            let row = rule_upsert(conn, params)?;
            emit(tx, "config.changed", json!({"kind": "rule"}));
            Ok(row)
        }
        "rule.delete" => {
            let id = p_str(params, "id").ok_or("缺少 id")?;
            let n = conn.execute("DELETE FROM rules WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            if n > 0 {
                emit(tx, "config.changed", json!({"kind": "rule"}));
            }
            Ok(json!({"removed": n}))
        }
        "waf.list" => Ok(json!({"items": waf_list(conn)?})),
        "waf.upsert" => {
            let row = waf_upsert(conn, params)?;
            emit(tx, "config.changed", json!({"kind": "waf"}));
            Ok(row)
        }
        "waf.delete" => {
            let id = p_str(params, "id").ok_or("缺少 id")?;
            let n = conn.execute("DELETE FROM waf_rules WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            if n > 0 {
                emit(tx, "config.changed", json!({"kind": "waf"}));
            }
            Ok(json!({"removed": n}))
        }
        "cert.list" => Ok(json!({"items": cert_list(conn)?})),
        "cert.upsert" => {
            let row = cert_upsert(conn, params)?;
            emit(tx, "config.changed", json!({"kind": "cert"}));
            Ok(row)
        }
        "cert.delete" => {
            let id = p_str(params, "id").ok_or("缺少 id")?;
            let n = conn.execute("DELETE FROM certificate WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            if n > 0 {
                emit(tx, "config.changed", json!({"kind": "cert"}));
            }
            Ok(json!({"removed": n}))
        }
        "traffic.flush" => {
            let items = params.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut count = 0usize;
            let tx_db = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            for it in items {
                let bucket = it.get("bucket").and_then(|v| v.as_i64()).unwrap_or(0);
                let site_id = it.get("site_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let status = it.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
                let requests = it.get("requests").and_then(|v| v.as_i64()).unwrap_or(0);
                let bytes_in = it.get("bytes_in").and_then(|v| v.as_i64()).unwrap_or(0);
                let bytes_out = it.get("bytes_out").and_then(|v| v.as_i64()).unwrap_or(0);
                let blocked = it.get("blocked").and_then(|v| v.as_i64()).unwrap_or(0);
                if requests <= 0 && blocked <= 0 {
                    continue;
                }
                tx_db
                    .execute(
                        "INSERT INTO traffic_minute(bucket,site_id,status,requests,bytes_in,bytes_out,blocked)
                         VALUES(?1,?2,?3,?4,?5,?6,?7)
                         ON CONFLICT(bucket,site_id,status) DO UPDATE SET
                           requests=requests+excluded.requests,
                           bytes_in=bytes_in+excluded.bytes_in,
                           bytes_out=bytes_out+excluded.bytes_out,
                           blocked=blocked+excluded.blocked",
                        params![bucket, site_id, status, requests, bytes_in, bytes_out, blocked],
                    )
                    .map_err(|e| e.to_string())?;
                count += 1;
            }
            tx_db.commit().map_err(|e| e.to_string())?;
            Ok(json!({"flushed": count}))
        }
        "traffic.log" => {
            let items = params.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let tx_db = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let mut stmt = tx_db
                .prepare(
                    "INSERT INTO traffic_log(ts,ip,method,host,path,query,status,bytes_in,bytes_out,duration_ms,site_id,blocked,ua)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                )
                .map_err(|e| e.to_string())?;
            let mut count = 0usize;
            for it in items.iter().take(1000) {
                stmt.execute(params![
                    it.get("ts").and_then(|v| v.as_i64()).unwrap_or_else(now_secs),
                    p_str(it, "ip").unwrap_or_default(),
                    p_str(it, "method").unwrap_or_default(),
                    p_str(it, "host").unwrap_or_default(),
                    p_str(it, "path").unwrap_or_default(),
                    p_str(it, "query").unwrap_or_default(),
                    it.get("status").and_then(|v| v.as_i64()).unwrap_or(0),
                    it.get("bytesIn").and_then(|v| v.as_i64()).unwrap_or(0),
                    it.get("bytesOut").and_then(|v| v.as_i64()).unwrap_or(0),
                    it.get("durationMs").and_then(|v| v.as_i64()).unwrap_or(0),
                    p_str(it, "siteId").unwrap_or_default(),
                    it.get("blocked").and_then(|v| v.as_i64()).unwrap_or(0),
                    p_str(it, "ua").unwrap_or_default(),
                ])
                .map_err(|e| e.to_string())?;
                count += 1;
            }
            drop(stmt);
            tx_db.commit().map_err(|e| e.to_string())?;
            Ok(json!({"logged": count}))
        }
        "traffic.logs" => traffic_logs(conn, params),
        "ban.hits" => {
            let items = params.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let tx_db = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let mut stmt = tx_db.prepare("UPDATE ban SET hits = hits + ?2 WHERE id = ?1").map_err(|e| e.to_string())?;
            let mut count = 0usize;
            for it in items {
                let id = match p_str(&it, "id") { Some(v) => v, None => continue };
                let n = it.get("hits").and_then(|v| v.as_i64()).unwrap_or(0);
                if n <= 0 { continue; }
                if stmt.execute(params![id, n]).map_err(|e| e.to_string())? > 0 { count += 1; }
            }
            drop(stmt);
            tx_db.commit().map_err(|e| e.to_string())?;
            Ok(json!({"updated": count}))
        }
        "traffic.stats" => traffic_stats(conn, p_i64(params, "minutes").unwrap_or(60)),
        "audit.add" => {
            let action = p_str(params, "action").ok_or("缺少 action")?;
            let id = gen_id();
            conn.execute(
                "INSERT INTO audit_log(id,action,target,operator,source_ip,detail,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    id,
                    action,
                    p_str(params, "target").unwrap_or_default(),
                    p_str(params, "operator").unwrap_or_default(),
                    p_str(params, "source_ip").unwrap_or_default(),
                    params.get("detail").map(|v| v.to_string()).unwrap_or_else(|| "{}".into()),
                    now_secs(),
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({"id": id}))
        }
        "audit.list" => {
            let limit = p_i64(params, "limit").unwrap_or(50).clamp(1, 500);
            let mut stmt = conn
                .prepare("SELECT id,action,target,operator,source_ip,detail,created_at FROM audit_log ORDER BY created_at DESC LIMIT ?1")
                .map_err(|e| e.to_string())?;
            let items = stmt
                .query_map(params![limit], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "action": r.get::<_, String>(1)?,
                        "target": r.get::<_, String>(2)?,
                        "operator": r.get::<_, String>(3)?,
                        "sourceIp": r.get::<_, String>(4)?,
                        "detail": r.get::<_, String>(5)?,
                        "createdAt": r.get::<_, i64>(6)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(json!({"items": items}))
        }
        "admin.ensure" => {
            let username = p_str(params, "username").unwrap_or_else(|| "admin".into());
            let salt = p_str(params, "salt").ok_or("缺少 salt")?;
            let hash = p_str(params, "hash").ok_or("缺少 hash")?;
            let changed = conn
                .execute(
                    "INSERT INTO admin_user(username,salt,hash,created_at) VALUES(?1,?2,?3,?4)
                     ON CONFLICT(username) DO UPDATE SET salt=excluded.salt, hash=excluded.hash",
                    params![username, salt, hash, now_secs()],
                )
                .map_err(|e| e.to_string())?;
            Ok(json!({"changed": changed}))
        }
        "auth.user" => {
            let username = p_str(params, "username").unwrap_or_else(|| "admin".into());
            let row: Option<(String, String)> = conn
                .query_row("SELECT salt, hash FROM admin_user WHERE username = ?1", params![username], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()
                .map_err(|e| e.to_string())?;
            match row {
                Some((salt, hash)) => Ok(json!({"salt": salt, "hash": hash})),
                None => Err("用户不存在".into()),
            }
        }
        "session.create" => {
            let username = p_str(params, "username").unwrap_or_else(|| "admin".into());
            let ttl = p_i64(params, "ttl_secs").unwrap_or(7 * 86400).clamp(60, 90 * 86400);
            let token = random_token();
            let now = now_secs();
            conn.execute(
                "INSERT INTO admin_session(token,username,created_at,expires_at) VALUES(?1,?2,?3,?4)",
                params![token, username, now, now + ttl],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({"token": token, "expiresAt": now + ttl}))
        }
        "session.verify" => {
            let token = p_str(params, "token").ok_or("缺少 token")?;
            let row: Option<(String, i64)> = conn
                .query_row(
                    "SELECT username, expires_at FROM admin_session WHERE token = ?1",
                    params![token],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match row {
                Some((u, exp)) if exp > now_secs() => Ok(json!({"username": u})),
                Some(_) => {
                    let _ = conn.execute("DELETE FROM admin_session WHERE token = ?1", params![token]);
                    Err("会话已过期".into())
                }
                None => Err("会话不存在".into()),
            }
        }
        "session.cleanup" => {
            let n = conn
                .execute("DELETE FROM admin_session WHERE expires_at <= ?1", params![now_secs()])
                .map_err(|e| e.to_string())?;
            Ok(json!({"removed": n}))
        }
        "session.delete" => {
            let token = p_str(params, "token").ok_or("缺少 token")?;
            let n = conn.execute("DELETE FROM admin_session WHERE token = ?1", params![token]).map_err(|e| e.to_string())?;
            Ok(json!({"removed": n}))
        }
        other => Err(format!("未知方法：{other}")),
    }
}

fn random_token() -> String {
    use rand::RngCore;
    let mut buf = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn do_ban_add(conn: &Connection, cfg: &Config, tx: &broadcast::Sender<RpcEvent>, target_raw: &str, params: &Value) -> Result<Value, String> {
    let cidr = parse_target(target_raw)?;
    let is_manual = p_str(params, "source").unwrap_or_else(|| source::MANUAL.into()) == source::MANUAL;
    let wl = whitelist_cidrs(conn);
    if is_manual {
        if overlaps_whitelist(&cidr, &wl) {
            return Err("目标与白名单重叠，请先调整白名单".into());
        }
    } else {
        // 自动封禁只允许单个 IP，且跳过内网/白名单
        if !cidr.is_single() {
            return Err("自动封禁只接受单个 IP".into());
        }
        let ip = if cidr.v6 {
            std::net::IpAddr::V6(std::net::Ipv6Addr::from(cidr.start))
        } else {
            std::net::IpAddr::V4(std::net::Ipv4Addr::from(cidr.start as u32))
        };
        if is_protected_ip(ip) {
            return Err("受保护地址不参与自动封禁".into());
        }
        if rp_core::ban::WhitelistTable::build(&wl).contains(ip) {
            return Err("白名单地址不参与自动封禁".into());
        }
    }

    let ttl = match p_i64(params, "ttl_secs") {
        Some(0) => None,
        Some(v) if v < 0 => return Err("ttl_secs 不能为负".into()),
        Some(v) => Some(v.min(cfg.ban.max_ttl_secs)),
        None => Some(cfg.ban.default_ttl_secs.min(cfg.ban.max_ttl_secs)),
    };
    let now = now_secs();
    let expires_at = ttl.map(|t| now + t);
    let target_text = if target_raw.contains('-') {
        target_raw.trim().to_string()
    } else {
        cidr.to_text()
    };
    let method = p_str(params, "method").unwrap_or_else(|| rp_core::ban::method::DROP.into());
    let kernel = p_bool(params, "kernel").unwrap_or(cfg.ban.kernel_enabled);
    let (row, created) = insert_ban(
        conn,
        &target_text,
        &cidr,
        &p_str(params, "reason").unwrap_or_default(),
        &p_str(params, "source").unwrap_or_else(|| source::MANUAL.into()),
        &method,
        &p_str(params, "created_by").unwrap_or_default(),
        expires_at,
        kernel,
    )?;
    emit(tx, "ban.changed", json!({"reason": "add", "target": target_text}));
    Ok(json!({
        "created": created,
        "ban": row.to_json(now),
        "entries": cidr.to_cidrs().iter().map(|c| c.to_text()).collect::<Vec<_>>(),
    }))
}

fn site_list(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare("SELECT id,name,enabled,listen_port,server_names,target_scheme,target_host,target_port,target_path,preserve_host,cache_enabled,cache_ttl,created_at,updated_at FROM sites ORDER BY created_at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "enabled": r.get::<_, i64>(2)? != 0,
                "listenPort": r.get::<_, i64>(3)?,
                "serverNames": r.get::<_, String>(4)?,
                "targetScheme": r.get::<_, String>(5)?,
                "targetHost": r.get::<_, String>(6)?,
                "targetPort": r.get::<_, i64>(7)?,
                "targetPath": r.get::<_, String>(8)?,
                "preserveHost": r.get::<_, i64>(9)? != 0,
                "cacheEnabled": r.get::<_, i64>(10)? != 0,
                "cacheTtl": r.get::<_, i64>(11)?,
                "createdAt": r.get::<_, i64>(12)?,
                "updatedAt": r.get::<_, i64>(13)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn site_upsert(conn: &Connection, params: &Value) -> Result<Value, String> {
    let id = p_str(params, "id").filter(|s| !s.is_empty()).unwrap_or_else(gen_id);
    let now = now_secs();
    let name = p_str(params, "name").unwrap_or_else(|| "未命名站点".into());
    let target_host = p_str(params, "targetHost").ok_or("缺少 targetHost")?;
    conn.execute(
        "INSERT INTO sites(id,name,enabled,listen_port,server_names,target_scheme,target_host,target_port,target_path,preserve_host,cache_enabled,cache_ttl,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?13)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, enabled=excluded.enabled, listen_port=excluded.listen_port,
           server_names=excluded.server_names, target_scheme=excluded.target_scheme,
           target_host=excluded.target_host, target_port=excluded.target_port,
           target_path=excluded.target_path, preserve_host=excluded.preserve_host,
           cache_enabled=excluded.cache_enabled, cache_ttl=excluded.cache_ttl, updated_at=excluded.updated_at",
        params![
            id,
            name,
            if p_bool(params, "enabled").unwrap_or(true) { 1 } else { 0 },
            p_i64(params, "listenPort").unwrap_or(8080),
            p_str(params, "serverNames").unwrap_or_default(),
            p_str(params, "targetScheme").unwrap_or_else(|| "https".into()),
            target_host,
            p_i64(params, "targetPort").unwrap_or(443),
            p_str(params, "targetPath").unwrap_or_default(),
            if p_bool(params, "preserveHost").unwrap_or(false) { 1 } else { 0 },
            if p_bool(params, "cacheEnabled").unwrap_or(false) { 1 } else { 0 },
            p_i64(params, "cacheTtl").unwrap_or(60),
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    let items = site_list(conn)?;
    Ok(items.into_iter().find(|s| s["id"] == id).unwrap_or(Value::Null))
}

fn cert_list(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare("SELECT id,domain,alt_names,cert_pem,key_pem,source,expires_at,created_at,updated_at FROM certificate ORDER BY created_at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let alt: String = r.get(2)?;
            let alt_names: Vec<String> = alt.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "domain": r.get::<_, String>(1)?,
                "altNames": alt_names,
                "certPem": r.get::<_, String>(3)?,
                "keyPem": r.get::<_, String>(4)?,
                "source": r.get::<_, String>(5)?,
                "expiresAt": r.get::<_, Option<i64>>(6)?,
                "createdAt": r.get::<_, i64>(7)?,
                "updatedAt": r.get::<_, i64>(8)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn cert_upsert(conn: &Connection, params: &Value) -> Result<Value, String> {
    let domain = p_str(params, "domain").map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    if domain.is_empty() {
        return Err("缺少 domain（默认证书请填 *）".into());
    }
    let cert_pem = p_str(params, "certPem").ok_or("缺少 certPem")?;
    let key_pem = p_str(params, "keyPem").ok_or("缺少 keyPem")?;
    // 先校验：PEM 可解析、私钥受支持、证书与私钥匹配。失败就不写库。
    rp_core::tls::build_certified_key(&cert_pem, &key_pem)?;
    let meta = rp_core::tls::parse_cert_pem(&cert_pem)?;
    let expires_at = p_i64(params, "expiresAt").or(meta.expires_at);
    let alt_names: Vec<String> = match params.get("altNames") {
        Some(Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(|s| s.trim().to_ascii_lowercase())).filter(|s| !s.is_empty()).collect(),
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect(),
        _ => meta.names.iter().filter(|n| *n != &domain && domain != "*").cloned().collect(),
    };
    let now = now_secs();
    let existing: Option<String> = match p_str(params, "id").filter(|s| !s.is_empty()) {
        Some(id) => Some(id),
        None => conn
            .query_row("SELECT id FROM certificate WHERE domain = ?1 ORDER BY created_at LIMIT 1", params![domain], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?,
    };
    let id = existing.unwrap_or_else(gen_id);
    let source = p_str(params, "source").unwrap_or_else(|| "upload".into());
    conn.execute(
        "INSERT INTO certificate(id,domain,alt_names,cert_pem,key_pem,source,expires_at,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)
         ON CONFLICT(id) DO UPDATE SET
           domain=excluded.domain, alt_names=excluded.alt_names, cert_pem=excluded.cert_pem,
           key_pem=excluded.key_pem, source=excluded.source, expires_at=excluded.expires_at,
           updated_at=excluded.updated_at",
        params![id, domain, alt_names.join(","), cert_pem, key_pem, source, expires_at, now],
    )
    .map_err(|e| e.to_string())?;
    let items = cert_list(conn)?;
    Ok(items.into_iter().find(|c| c["id"] == id).unwrap_or(Value::Null))
}

fn rule_list(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare("SELECT id,site_id,name,enabled,priority,match_path,match_method,action,target,status,created_at,updated_at FROM rules ORDER BY priority DESC, created_at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "siteId": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "enabled": r.get::<_, i64>(3)? != 0,
                "priority": r.get::<_, i64>(4)?,
                "matchPath": r.get::<_, String>(5)?,
                "matchMethod": r.get::<_, String>(6)?,
                "action": r.get::<_, String>(7)?,
                "target": r.get::<_, String>(8)?,
                "status": r.get::<_, i64>(9)?,
                "createdAt": r.get::<_, i64>(10)?,
                "updatedAt": r.get::<_, i64>(11)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn rule_upsert(conn: &Connection, params: &Value) -> Result<Value, String> {
    let id = p_str(params, "id").filter(|s| !s.is_empty()).unwrap_or_else(gen_id);
    let now = now_secs();
    conn.execute(
        "INSERT INTO rules(id,site_id,name,enabled,priority,match_path,match_method,action,target,status,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)
         ON CONFLICT(id) DO UPDATE SET
           site_id=excluded.site_id, name=excluded.name, enabled=excluded.enabled, priority=excluded.priority,
           match_path=excluded.match_path, match_method=excluded.match_method, action=excluded.action,
           target=excluded.target, status=excluded.status, updated_at=excluded.updated_at",
        params![
            id,
            p_str(params, "siteId").unwrap_or_default(),
            p_str(params, "name").unwrap_or_default(),
            if p_bool(params, "enabled").unwrap_or(true) { 1 } else { 0 },
            p_i64(params, "priority").unwrap_or(0),
            p_str(params, "matchPath").unwrap_or_default(),
            p_str(params, "matchMethod").unwrap_or_default(),
            p_str(params, "action").unwrap_or_else(|| "proxy".into()),
            p_str(params, "target").unwrap_or_default(),
            p_i64(params, "status").unwrap_or(0),
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(rule_list(conn)?.into_iter().find(|r| r["id"] == id).unwrap_or(Value::Null))
}

fn waf_list(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare("SELECT id,name,enabled,kind,pattern,action,created_at,updated_at FROM waf_rules ORDER BY created_at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "enabled": r.get::<_, i64>(2)? != 0,
                "kind": r.get::<_, String>(3)?,
                "pattern": r.get::<_, String>(4)?,
                "action": r.get::<_, String>(5)?,
                "createdAt": r.get::<_, i64>(6)?,
                "updatedAt": r.get::<_, i64>(7)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn waf_upsert(conn: &Connection, params: &Value) -> Result<Value, String> {
    let id = p_str(params, "id").filter(|s| !s.is_empty()).unwrap_or_else(gen_id);
    let now = now_secs();
    let kind = p_str(params, "kind").unwrap_or_else(|| "path".into());
    let pattern = p_str(params, "pattern").ok_or("缺少 pattern")?;
    if kind == "cidr" {
        parse_target(&pattern).map_err(|e| format!("CIDR 规则非法：{e}"))?;
    }
    conn.execute(
        "INSERT INTO waf_rules(id,name,enabled,kind,pattern,action,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?7)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, kind=excluded.kind,
           pattern=excluded.pattern, action=excluded.action, updated_at=excluded.updated_at",
        params![
            id,
            p_str(params, "name").unwrap_or_default(),
            if p_bool(params, "enabled").unwrap_or(true) { 1 } else { 0 },
            kind,
            pattern,
            p_str(params, "action").unwrap_or_else(|| "block".into()),
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(waf_list(conn)?.into_iter().find(|r| r["id"] == id).unwrap_or(Value::Null))
}

/// 逐请求明细查询：时间范围 + IP / 站点 / 状态 / 拦截 / 关键字筛选，分页返回。
fn traffic_logs(conn: &Connection, params: &Value) -> Result<Value, String> {
    let minutes = p_i64(params, "minutes").unwrap_or(60).clamp(1, 60 * 24 * 30);
    let since = now_secs().saturating_sub(minutes.saturating_mul(60));
    let mut where_sql = vec!["ts >= ?1".to_string()];
    let mut args: Vec<SqlValue> = vec![SqlValue::Integer(since)];
    if let Some(ip) = p_str(params, "ip").filter(|s| !s.is_empty()) {
        where_sql.push("ip LIKE ?".into());
        args.push(SqlValue::Text(format!("%{}%", ip.trim())));
    }
    if let Some(site) = p_str(params, "siteId").filter(|s| !s.is_empty()) {
        where_sql.push("site_id = ?".into());
        args.push(SqlValue::Text(site));
    }
    if let Some(status) = p_i64(params, "status") {
        where_sql.push("status = ?".into());
        args.push(SqlValue::Integer(status));
    }
    if let Some(blocked) = p_bool(params, "blocked") {
        where_sql.push("blocked = ?".into());
        args.push(SqlValue::Integer(if blocked { 1 } else { 0 }));
    }
    if let Some(kw) = p_str(params, "keyword").filter(|s| !s.is_empty()) {
        where_sql.push("(path LIKE ? OR query LIKE ? OR host LIKE ?)".into());
        let like = format!("%{}%", kw.trim());
        args.push(SqlValue::Text(like.clone()));
        args.push(SqlValue::Text(like.clone()));
        args.push(SqlValue::Text(like));
    }
    let pred = where_sql.join(" AND ");
    let limit = p_i64(params, "limit").unwrap_or(50).clamp(1, 500);
    let offset = p_i64(params, "offset").unwrap_or(0).max(0);
    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM traffic_log WHERE {pred}"),
            params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let mut sql = format!(
        "SELECT ts,ip,method,host,path,query,status,bytes_in,bytes_out,duration_ms,site_id,blocked,ua
         FROM traffic_log WHERE {pred} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?"
    );
    args.push(SqlValue::Integer(limit));
    args.push(SqlValue::Integer(offset));
    sql.push(' ');
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let items = stmt
        .query_map(params_from_iter(args.iter()), |r| {
            Ok(json!({
                "ts": r.get::<_, i64>(0)?,
                "ip": r.get::<_, String>(1)?,
                "method": r.get::<_, String>(2)?,
                "host": r.get::<_, String>(3)?,
                "path": r.get::<_, String>(4)?,
                "query": r.get::<_, String>(5)?,
                "status": r.get::<_, i64>(6)?,
                "bytesIn": r.get::<_, i64>(7)?,
                "bytesOut": r.get::<_, i64>(8)?,
                "durationMs": r.get::<_, i64>(9)?,
                "siteId": r.get::<_, String>(10)?,
                "blocked": r.get::<_, i64>(11)?,
                "ua": r.get::<_, String>(12)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(json!({"items": items, "total": total, "limit": limit, "offset": offset}))
}

fn traffic_stats(conn: &Connection, minutes: i64) -> Result<Value, String> {
    let now = now_secs();
    let since = now / 60 - minutes.max(1);
    let mut stmt = conn
        .prepare(
            "SELECT bucket, SUM(requests), SUM(bytes_in), SUM(bytes_out), SUM(blocked)
             FROM traffic_minute WHERE bucket >= ?1 GROUP BY bucket ORDER BY bucket",
        )
        .map_err(|e| e.to_string())?;
    let series = stmt
        .query_map(params![since], |r| {
            Ok(json!({
                "bucket": r.get::<_, i64>(0)?,
                "requests": r.get::<_, i64>(1)?,
                "bytesIn": r.get::<_, i64>(2)?,
                "bytesOut": r.get::<_, i64>(3)?,
                "blocked": r.get::<_, i64>(4)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut total_requests = 0i64;
    let mut total_in = 0i64;
    let mut total_out = 0i64;
    let mut total_blocked = 0i64;
    for p in &series {
        total_requests += p["requests"].as_i64().unwrap_or(0);
        total_in += p["bytesIn"].as_i64().unwrap_or(0);
        total_out += p["bytesOut"].as_i64().unwrap_or(0);
        total_blocked += p["blocked"].as_i64().unwrap_or(0);
    }

    let mut stmt2 = conn
        .prepare("SELECT status, SUM(requests) FROM traffic_minute WHERE bucket >= ?1 GROUP BY status ORDER BY 2 DESC LIMIT 12")
        .map_err(|e| e.to_string())?;
    let by_status = stmt2
        .query_map(params![since], |r| {
            Ok(json!({"status": r.get::<_, i64>(0)?, "requests": r.get::<_, i64>(1)?}))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut stmt3 = conn
        .prepare("SELECT site_id, SUM(requests), SUM(bytes_out) FROM traffic_minute WHERE bucket >= ?1 GROUP BY site_id ORDER BY 2 DESC LIMIT 12")
        .map_err(|e| e.to_string())?;
    let by_site = stmt3
        .query_map(params![since], |r| {
            Ok(json!({
                "siteId": r.get::<_, String>(0)?,
                "requests": r.get::<_, i64>(1)?,
                "bytesOut": r.get::<_, i64>(2)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let active_bans: i64 = conn
        .query_row("SELECT COUNT(*) FROM ban WHERE expires_at IS NULL OR expires_at > ?1", params![now], |r| r.get(0))
        .unwrap_or(0);

    Ok(json!({
        "series": series,
        "totals": {
            "requests": total_requests,
            "bytesIn": total_in,
            "bytesOut": total_out,
            "blocked": total_blocked,
            "activeBans": active_bans,
        },
        "byStatus": by_status,
        "bySite": by_site,
        "minutes": minutes,
    }))
}

/// 启动时的初始化：建表、导入旧库
pub fn init(conn: &Connection, cfg: &Config) -> String {
    let mut notes = Vec::new();
    if !cfg.sqlite.legacy_db_path.is_empty() {
        match import_legacy(conn, std::path::Path::new(&cfg.sqlite.legacy_db_path)) {
            Ok(s) => notes.push(format!("旧库导入：{s}")),
            Err(e) => notes.push(format!("旧库导入失败：{e}")),
        }
    }
    let n = list_bans(conn, false).map(|v| v.len()).unwrap_or(0);
    notes.push(format!("封禁表 {n} 条"));
    notes.join("；")
}

/// 供测试/诊断用：把一行按 id 取出来
pub fn get_ban_by_id(conn: &Connection, id: &str) -> Option<BanRow> {
    conn.query_row(&format!("SELECT {BAN_COLS} FROM ban WHERE id = ?1"), params![id], row_from_sql)
        .optional()
        .ok()
        .flatten()
}
