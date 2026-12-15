//! 配置导出 / 完整备份 / 预览 / 恢复。
//!
//! 与旧 NestJS `backup.service.ts` 口径一致：
//! - 快照 `version = 2`；表名用旧 Prisma 的 camelCase；
//! - 敏感字段（证书私钥、DNS token、会话 signKey）导出时置空并打 `xxxRedacted`，恢复时跳过；
//! - 恢复按 spec upsert 幂等覆盖，单事务，任一步失败整体回滚。
//! 快照 JSON 由上层用 `rp_core::crypto` 的 scrypt+AES-GCM 信封加密后交给前端。

use crate::db::gen_id;
use crate::json_crud::Spec;
use crate::specs;
use rp_core::time::now_secs;
use rusqlite::Connection;
use serde_json::{json, Value};

pub const BACKUP_VERSION: i64 = 2;

/// 参与备份的表 + 旧表名 + spec。顺序即恢复顺序（被依赖的先写）。
/// None = 无 JSON spec 的专用表（ban），走手写逻辑。
fn tables() -> Vec<(&'static str, Option<Spec>)> {
    vec![
        ("ruleGroup", Some(specs::rule_group())),
        ("rule", Some(specs::rule())),
        ("site", Some(specs::site())),
        ("certificate", None),
        ("dnsAccount", Some(specs::dns_account())),
        ("bannedIp", None),
        ("proxySession", Some(specs::proxy_session())),
        ("wafAccessRule", Some(specs::waf_access_rule())),
        ("crawlerPathMark", Some(specs::crawler_path_mark())),
        ("ipMeta", Some(specs::ip_meta())),
        ("userGroup", Some(specs::user_group())),
    ]
}

fn sensitive_fields(table: &str) -> &'static [&'static str] {
    match table {
        "certificate" => &["keyPem"],
        "dnsAccount" => &["apiToken"],
        "proxySession" => &["signKey"],
        _ => &[],
    }
}

fn redact(table: &str, mut rows: Vec<Value>) -> Vec<Value> {
    let fields = sensitive_fields(table);
    if fields.is_empty() {
        return rows;
    }
    for row in &mut rows {
        if let Some(obj) = row.as_object_mut() {
            for f in fields {
                let present = obj.get(*f).map(|v| !v.is_null() && v.as_str() != Some("")).unwrap_or(false);
                if present {
                    obj.insert(f.to_string(), Value::Null);
                    obj.insert(format!("{f}Redacted"), json!(true));
                }
            }
        }
    }
    rows
}

fn clean_row(table: &str, raw: &Value) -> Option<Value> {
    let mut row = match raw.as_object() {
        Some(o) if o.contains_key("id") || o.contains_key("ip") || o.contains_key("target") => raw.clone(),
        _ => return None,
    };
    let obj = row.as_object_mut()?;
    let redacted: Vec<String> = obj.keys().filter(|k| k.ends_with("Redacted")).cloned().collect();
    for k in redacted {
        obj.remove(&k);
    }
    for f in sensitive_fields(table) {
        if obj.get(*f).map(|v| v.is_null()).unwrap_or(false) {
            obj.remove(*f);
        }
    }
    Some(row)
}

/// 读取单表所有行（JSON camelCase）。spec 表走 Spec::list，专用表手写。
fn read_table(conn: &Connection, table: &str, spec: &Option<Spec>) -> Result<Vec<Value>, String> {
    if let Some(sp) = spec {
        return sp.list(conn, None, vec![], 100_000, 0);
    }
    match table {
        "certificate" => crate::service::cert_list_public(conn),
        "bannedIp" => {
            let mut stmt = conn
                .prepare("SELECT id,target,method,reason,created_at,expires_at,hits FROM ban ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "target": r.get::<_, String>(1)?,
                        "method": r.get::<_, String>(2)?,
                        "reason": r.get::<_, String>(3)?,
                        "createdAt": r.get::<_, i64>(4)?,
                        "expiresAt": r.get::<_, i64>(5)?,
                        "hits": r.get::<_, i64>(6)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(rows)
        }
        _ => Ok(vec![]),
    }
}

/// 写单行（幂等 upsert）。spec 表走 Spec::upsert；专用表手写。
fn write_row(conn: &Connection, table: &str, spec: &Option<Spec>, row: &Value) -> Result<(), String> {
    if let Some(sp) = spec {
        sp.upsert(conn, row)?;
        return Ok(());
    }
    match table {
        "certificate" => {
            // 私钥在导出时被脱敏（keyPem 缺失）。此时若目标库已有该证书，只更新非敏感字段、
            // 保留原私钥；若不存在则整行跳过，避免写入空私钥导致证书失效。
            let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let has_key = row.get("keyPem").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
            let exists: bool = conn
                .query_row("SELECT COUNT(*) FROM certificate WHERE id=?1", [id], |r| r.get::<_, i64>(0))
                .map(|n| n > 0)
                .unwrap_or(false);
            if has_key {
                crate::service::cert_upsert_public(conn, row)?;
            } else if exists {
                let domain = row.get("domain").and_then(|v| v.as_str()).unwrap_or("");
                let cert_pem = row.get("certPem").and_then(|v| v.as_str()).unwrap_or("");
                let source = row.get("source").and_then(|v| v.as_str()).unwrap_or("");
                let expires = row.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
                conn.execute(
                    "UPDATE certificate SET domain=?2, cert_pem=?3, source=?4, expires_at=?5, updated_at=?6 WHERE id=?1",
                    rusqlite::params![id, domain, cert_pem, source, expires, now_secs()],
                )
                .map_err(|e| e.to_string())?;
            }
            // 既无私钥、目标也不存在 → 跳过（不写半张证书）
        }
        "bannedIp" => {
            let id = row.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(gen_id);
            let target = row.get("target").and_then(|v| v.as_str()).unwrap_or("");
            if target.is_empty() {
                return Ok(());
            }
            let method = row.get("method").and_then(|v| v.as_str()).unwrap_or("drop");
            let reason = row.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let created = row.get("createdAt").and_then(|v| v.as_i64()).unwrap_or_else(now_secs);
            let expires = row.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let hits = row.get("hits").and_then(|v| v.as_i64()).unwrap_or(0);
            conn.execute(
                "INSERT INTO ban(id,target,method,reason,created_at,expires_at,hits)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(id) DO UPDATE SET target=excluded.target, method=excluded.method,
                   reason=excluded.reason, created_at=excluded.created_at, expires_at=excluded.expires_at, hits=excluded.hits",
                rusqlite::params![id, target, method, reason, created, expires, hits],
            )
            .map_err(|e| e.to_string())?;
        }
        _ => {}
    }
    Ok(())
}

/// 导出完整快照（明文对象，未加密）。
pub fn export_snapshot(conn: &Connection) -> Result<Value, String> {
    let mut data = json!({});
    let mut counts = Vec::new();
    for (name, spec) in tables() {
        let rows = read_table(conn, name, &spec).unwrap_or_default();
        let rows = redact(name, rows);
        counts.push(json!({"table": name, "rows": rows.len()}));
        data[name] = json!(rows);
    }
    Ok(json!({
        "version": BACKUP_VERSION,
        "exportedAt": rp_core::crypto::iso_now(),
        "counts": counts,
        "data": data,
    }))
}

/// 预览快照：校验版本，返回各表行数。
pub fn preview_snapshot(snapshot: &Value) -> Result<Value, String> {
    if !snapshot.is_object() {
        return Err("备份内容格式错误".into());
    }
    if snapshot.get("version").and_then(|v| v.as_i64()) != Some(BACKUP_VERSION) {
        return Err(format!("备份版本不兼容（需要 {}）", BACKUP_VERSION));
    }
    let data = snapshot.get("data").and_then(|v| v.as_object()).ok_or("备份内容缺少 data")?;
    let counts: Vec<Value> = tables()
        .iter()
        .map(|(name, _)| {
            let n = data.get(*name).and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
            json!({"table": name, "rows": n})
        })
        .collect();
    Ok(json!({
        "version": BACKUP_VERSION,
        "exportedAt": snapshot.get("exportedAt").cloned().unwrap_or(json!("")),
        "counts": counts,
    }))
}

/// 恢复快照：单事务，按 spec upsert。apply=false 只预览不写。
pub fn restore_snapshot(conn: &Connection, snapshot: &Value, apply: bool) -> Result<Value, String> {
    let preview = preview_snapshot(snapshot)?;
    if !apply {
        return Ok(json!({
            "totalWritten": 0,
            "tables": preview.get("counts").cloned().unwrap_or(json!([])),
        }));
    }
    let data = snapshot.get("data").and_then(|v| v.as_object()).ok_or("备份内容缺少 data")?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut result_tables = Vec::new();
    let mut total = 0i64;
    for (name, spec) in tables() {
        let incoming = data.get(name).and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut written = 0i64;
        for raw in &incoming {
            if let Some(row) = clean_row(name, raw) {
                write_row(&tx, name, &spec, &row)?;
                written += 1;
            }
        }
        total += written;
        result_tables.push(json!({"table": name, "rows": written}));
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"totalWritten": total, "tables": result_tables}))
}

/// 导出应用配置（app_config 单例，camelCase 键），供 exportConfig 使用。
pub fn export_app_config(conn: &Connection) -> Result<Value, String> {
    crate::crud::app_config(conn)
}

/// 导入应用配置：只覆盖白名单键（沿用 app_config.update 的口径）。
pub fn import_app_config(conn: &Connection, input: &Value) -> Result<Value, String> {
    let mut merged = crate::crud::app_config(conn)?;
    if let (Some(a), Some(b)) = (merged.as_object_mut(), input.as_object()) {
        for (k, v) in b {
            if k != "id" {
                a.insert(k.clone(), v.clone());
            }
        }
    }
    // 复用 service 的 appConfig.update 落库逻辑：构造完整 config 走同一条路径
    crate::service::app_config_update_raw(conn, &merged)
}
