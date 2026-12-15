//! 把「<业务域>.<操作>」形式的 RPC 映射到通用表规格。

use crate::json_crud::Spec;
use crate::specs;
use rp_core::time::now_secs;
use serde_json::{json, Value};

fn spec_of(domain: &str) -> Option<Spec> {
    Some(match domain {
        "dnsAccount" => specs::dns_account(),
        "identityModule" => specs::identity_module(),
        "ruleGroup" => specs::rule_group(),
        "crawlerPathMark" => specs::crawler_path_mark(),
        "managedFolder" => specs::managed_folder(),
        "managedFile" => specs::managed_file(),
        "userGroup" => specs::user_group(),
        "ipMeta" => specs::ip_meta(),
        "apiKey" => specs::api_key(),
        "userPolicy" => specs::user_policy(),
        "strategyTemplate" => specs::strategy_template(),
        "bannedDevice" => specs::banned_device(),
        "session" => specs::proxy_session(),
        "page" => specs::page(),
        "worker" => specs::worker(),
        "workerKv" => specs::worker_kv(),
        "wafAccessRule" => specs::waf_access_rule(),
        "deviceIdentity" => specs::device_identity(),
        "gatewayPort" => specs::gateway_port(),
        "plugin" => specs::plugin(),
        "authAttempt" => specs::auth_attempt(),
        "clusterNode" => specs::cluster_node(),
        "cacheRule" => specs::cache_rule(),
        _ => return None,
    })
}

/// 业务唯一键：避免同 prefix / userName 插入第二条触发 UNIQUE 失败。
fn unique_keys(domain: &str) -> &'static [(&'static str, &'static str)] {
    match domain {
        "apiKey" => &[("prefix", "prefix"), ("keyHash", "key_hash")],
        "userPolicy" => &[("userName", "user_name")],
        "bannedDevice" => &[("deviceKey", "device_key")],
        "deviceIdentity" => &[("deviceId", "device_id")],
        "page" => &[("name", "name")],
        "worker" => &[("name", "name")],
        "managedFolder" => &[("name", "name")],
        "managedFile" => &[("assetName", "asset_name")],
        "plugin" => &[("id", "id")],
        _ => &[],
    }
}

pub fn route(conn: &rusqlite::Connection, method: &str, params: &Value) -> Result<Option<Value>, String> {
    let (domain, op) = match method.split_once('.') { Some(v) => v, None => return Ok(None) };
    let spec = match spec_of(domain) { Some(s) => s, None => return Ok(None) };
    let out: Result<Value, String> = match op {
        "list" => {
            let (where_sql, args) = spec.filters(params);
            let where_ref = if where_sql.is_empty() { None } else { Some(where_sql.as_str()) };
            spec.list(
                conn,
                where_ref,
                args,
                params.get("limit").and_then(|v| v.as_i64()).unwrap_or(200).clamp(1, 1000),
                params.get("offset").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
            )
            .map(|items| json!({"items": items}))
        }
        "get" => {
            let id = params.get("id").and_then(|v| v.as_str()).ok_or("缺少 id")?;
            spec.get(conn, id).map(|v| v.unwrap_or(Value::Null))
        }
        "upsert" => {
            let mut input = params.clone();
            if input.get("id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                for (json_key, col_key) in unique_keys(domain) {
                    if let Some(v) = params.get(*json_key).and_then(|v| v.as_str()) {
                        if let Ok(Some(id)) = spec.find_id_by(conn, col_key, v) {
                            input.as_object_mut().unwrap().insert("id".into(), json!(id));
                            break;
                        }
                    }
                }
            }
            if domain == "cacheRule" {
                input = normalize_cache_rule(&input);
            }
            spec.upsert(conn, &input)
        }
        "delete" => {
            let id = params.get("id").and_then(|v| v.as_str()).ok_or("缺少 id")?;
            spec.delete(conn, id).map(|n| json!({"removed": n}))
        }
        "count" => {
            let (where_sql, args) = spec.filters(params);
            let clause = if where_sql.is_empty() { String::new() } else { format!("WHERE {where_sql}") };
            let mut stmt = conn
                .prepare(&format!("SELECT COUNT(*) FROM {} {clause}", spec.table))
                .map_err(|e| e.to_string())?;
            stmt.query_row(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0))
                .map(|n| json!({"count": n}))
                .map_err(|e| e.to_string())
        }
        _ => return Ok(None),
    };
    Ok(Some(out?))
}

/// 缓存规则写入归一化：与旧后端 `CdnService.saveRule` 对齐的默认值与范围钳制，
/// 避免面板只传部分字段时落成 disabled / ttl=0 / 空路径前缀。
fn normalize_cache_rule(input: &Value) -> Value {
    let mut out = input.as_object().cloned().unwrap_or_default();
    let site = out.get("siteId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    out.insert("siteId".into(), json!(site));
    let prefix = out.get("pathPrefix").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    out.insert("pathPrefix".into(), json!(if prefix.is_empty() { "/" } else { &prefix }));
    let enabled = out.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    out.insert("enabled".into(), json!(enabled));
    let ttl = out.get("ttlSeconds").and_then(|v| v.as_i64()).unwrap_or(60).clamp(1, 86_400);
    out.insert("ttlSeconds".into(), json!(ttl));
    let qm = match out.get("queryMode").and_then(|v| v.as_str()).unwrap_or("all").trim().to_ascii_lowercase().as_str() {
        "ignore" => "ignore",
        "allowlist" => "allowlist",
        _ => "all",
    };
    out.insert("queryMode".into(), json!(qm));
    let allow = out.get("queryAllow").and_then(|v| v.as_str()).unwrap_or("").to_string();
    out.insert("queryAllow".into(), json!(allow));
    let vm = match out.get("varyMode").and_then(|v| v.as_str()).unwrap_or("strict").trim().to_ascii_lowercase().as_str() {
        "accept-language" => "accept-language",
        _ => "strict",
    };
    out.insert("varyMode".into(), json!(vm));
    let stale = out.get("staleSeconds").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 3600);
    out.insert("staleSeconds".into(), json!(stale));
    let prio = out.get("priority").and_then(|v| v.as_i64()).unwrap_or(0);
    out.insert("priority".into(), json!(prio));
    Value::Object(out)
}

/// snake_case 列名 → camelCase 键名（GraphQL ConfigModel 用 camelCase）。
fn camel_key(col: &str) -> String {
    let mut out = String::with_capacity(col.len());
    let mut upper = false;
    for ch in col.chars() {
        if ch == '_' {
            upper = true;
            continue;
        }
        if upper {
            out.extend(ch.to_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn is_bool_col(col: &str) -> bool {
    matches!(
        col,
        "console_enabled"
            | "default_proxy"
            | "cookie_secure"
            | "mask_sensitive_body"
            | "mask_sensitive_headers"
            | "device_lookup_enabled"
            | "use_preview_engine"
    )
}

fn is_int_col(col: &str) -> bool {
    matches!(
        col,
        "login_expired_status" | "console_port" | "min_error_samples" | "max_upload_bytes" | "drag_press_ms" | "updated_at"
    )
}

/// 应用配置单例：不存在时按旧后端默认值创建。
/// 返回 camelCase + 正确类型（bool/int/float），与旧 NestJS GraphQL ConfigModel 对齐。
pub fn app_config(conn: &rusqlite::Connection) -> Result<Value, String> {
    let mut stmt = conn.prepare("SELECT * FROM app_config WHERE id='singleton'").map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    if let Some(r) = rows.next().map_err(|e| e.to_string())? {
        let mut out = serde_json::Map::new();
        for (i, col) in r.as_ref().column_names().iter().enumerate() {
            let col: &str = *col;
            let raw: rusqlite::types::Value = r.get(i).unwrap_or(rusqlite::types::Value::Null);
            let key = camel_key(col);
            let v = match raw {
                rusqlite::types::Value::Null => Value::Null,
                rusqlite::types::Value::Integer(n) => {
                    if is_bool_col(col) {
                        json!(n != 0)
                    } else if col == "traffic_log_sample_rate" {
                        json!(n as f64)
                    } else if is_int_col(col) {
                        json!(n)
                    } else {
                        json!(n.to_string())
                    }
                }
                rusqlite::types::Value::Real(f) => {
                    if col == "traffic_log_sample_rate" {
                        json!(f)
                    } else {
                        json!(f)
                    }
                }
                rusqlite::types::Value::Text(t) => {
                    if col == "traffic_log_sample_rate" {
                        // 空串 = 未在面板设置过（引擎沿用启动配置）
                        match t.trim().parse::<f64>() {
                            Ok(f) => json!(f),
                            Err(_) => Value::Null,
                        }
                    } else if is_bool_col(col) {
                        json!(t == "1" || t.eq_ignore_ascii_case("true"))
                    } else if is_int_col(col) {
                        match t.trim().parse::<i64>() {
                            Ok(n) => json!(n),
                            Err(_) => Value::Null,
                        }
                    } else {
                        json!(t)
                    }
                }
                rusqlite::types::Value::Blob(_) => Value::Null,
            };
            out.insert(key, v);
        }
        return Ok(Value::Object(out));
    }
    let now = now_secs();
    conn.execute(
        "INSERT OR IGNORE INTO app_config(id,upstream_base,console_path,console_enabled,theme,default_proxy,engine_tier,updated_at)
         VALUES('singleton','https://s.boeyu.com','/_console',1,'light',1,'rust',?1)",
        [now],
    )
    .map_err(|e| e.to_string())?;
    Ok(json!({
        "id": "singleton", "upstreamBase": "https://s.boeyu.com", "consolePath": "/_console",
        "consoleEnabled": true, "theme": "light", "defaultProxy": true, "engineTier": "rust",
        "otaFullUrl": ""
    }))
}

/// 集群状态 KV
pub fn cluster_state(conn: &rusqlite::Connection, key: Option<&str>, value: Option<&str>) -> Result<Value, String> {
    match (key, value) {
        (Some(k), None) => {
            let v: Option<String> = conn
                .query_row("SELECT value FROM cluster_state WHERE key=?1", [k], |r| r.get(0))
                .ok();
            Ok(json!({"key": k, "value": v}))
        }
        (Some(k), Some(v)) => {
            conn.execute(
                "INSERT INTO cluster_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [k, v],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({"key": k, "value": v}))
        }
        _ => {
            let mut stmt = conn.prepare("SELECT key,value FROM cluster_state").map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok(json!({"key": r.get::<_, String>(0)?, "value": r.get::<_, String>(1)?})))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(json!({"items": rows}))
        }
    }
}

/// worker_kv 的三元键操作
pub fn worker_kv(conn: &rusqlite::Connection, params: &Value) -> Result<Value, String> {
    let worker = params.get("workerName").and_then(|v| v.as_str()).unwrap_or("");
    let key = params.get("key").and_then(|v| v.as_str()).unwrap_or("");
    match params.get("value") {
        Some(v) => {
            let id = params.get("id").and_then(|s| s.as_str()).unwrap_or("kv");
            conn.execute(
                "INSERT INTO worker_kv(id,worker_name,key,value,updated_at) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(worker_name,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
                rusqlite::params![id, worker, key, v.as_str().unwrap_or(""), now_secs()],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({"ok": true}))
        }
        None => {
            let v: Option<String> = conn
                .query_row("SELECT value FROM worker_kv WHERE worker_name=?1 AND key=?2", [worker, key], |r| r.get(0))
                .ok();
            Ok(json!({"value": v}))
        }
    }
}
