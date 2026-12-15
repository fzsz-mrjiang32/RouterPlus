use rp_core::config::Config;
use rp_core::rpc::RpcEvent;
use rp_sqlite::db::{open, SCHEMA};
use rp_sqlite::service;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::broadcast;

fn setup() -> (Connection, Config, broadcast::Sender<RpcEvent>) {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    rp_sqlite::db::migrate(&conn).unwrap();
    let (tx, _) = broadcast::channel(64);
    (conn, Config::default(), tx)
}

#[test]
fn all_business_tables_exist() {
    let (conn, _, _) = setup();
    let tables = [
        "dns_account", "identity_module", "rule_group", "crawler_path_mark", "managed_file", "managed_folder",
        "user_group", "ip_meta", "api_key", "user_policy", "strategy_template", "banned_device", "proxy_session",
        "app_config", "page", "worker", "worker_kv", "waf_access_rule", "device_identity", "gateway_port", "plugin",
        "auth_attempt", "cluster_node", "cluster_state", "cache_rule",
    ];
    for t in tables {
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [t], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "缺少表 {t}");
    }
    // 老库升级也覆盖扩展列
    let cols: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('sites')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    for c in ["tls_port", "protocols", "upstream_kind", "order_no"] {
        assert!(cols.contains(&c.to_string()), "sites 缺少列 {c}");
    }
}

#[test]
fn generic_crud_upsert_list_filter_delete() {
    let (conn, cfg, tx) = setup();
    let a = service::handle(
        &conn,
        &cfg,
        &tx,
        "wafAccessRule.upsert",
        &json!({"list": "blacklist", "kind": "cidr", "pattern": "1.2.3.0/24", "enabled": true}),
    )
    .unwrap();
    assert!(!a["id"].as_str().unwrap().is_empty());
    assert_eq!(a["enabled"], json!(true));

    service::handle(
        &conn,
        &cfg,
        &tx,
        "wafAccessRule.upsert",
        &json!({"list": "whitelist", "kind": "cidr", "pattern": "9.9.9.0/24", "enabled": true}),
    )
    .unwrap();
    let all = service::handle(&conn, &cfg, &tx, "wafAccessRule.list", &json!({})).unwrap();
    assert_eq!(all["items"].as_array().unwrap().len(), 2);
    let filtered = service::handle(&conn, &cfg, &tx, "wafAccessRule.list", &json!({"list": "blacklist"})).unwrap();
    assert_eq!(filtered["items"].as_array().unwrap().len(), 1);

    let id = a["id"].as_str().unwrap();
    let got = service::handle(&conn, &cfg, &tx, "wafAccessRule.get", &json!({"id": id})).unwrap();
    assert_eq!(got["pattern"], "1.2.3.0/24");
    let del = service::handle(&conn, &cfg, &tx, "wafAccessRule.delete", &json!({"id": id})).unwrap();
    assert_eq!(del["removed"], 1);
}

#[test]
fn unique_key_upsert_reuses_row() {
    let (conn, cfg, tx) = setup();
    let first = service::handle(&conn, &cfg, &tx, "userPolicy.upsert", &json!({"userName": "alice", "policyJson": {"a": 1}})).unwrap();
    let second = service::handle(&conn, &cfg, &tx, "userPolicy.upsert", &json!({"userName": "alice", "note": "updated"})).unwrap();
    assert_eq!(first["id"], second["id"]);
    assert_eq!(second["policyJson"], json!({"a": 1}), "未提供的字段沿用旧值");
    assert_eq!(second["note"], "updated");
    let list = service::handle(&conn, &cfg, &tx, "userPolicy.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
}

#[test]
fn app_config_and_cluster_state() {
    let (conn, cfg, tx) = setup();
    let c = service::handle(&conn, &cfg, &tx, "appConfig.get", &json!({})).unwrap();
    assert_eq!(c["upstreamBase"], "https://s.boeyu.com");
    service::handle(&conn, &cfg, &tx, "appConfig.update", &json!({"config": {"theme": "dark", "consoleEnabled": false}})).unwrap();
    let c = service::handle(&conn, &cfg, &tx, "appConfig.get", &json!({})).unwrap();
    assert_eq!(c["theme"], "dark");
    assert_eq!(c["consoleEnabled"], false);

    service::handle(&conn, &cfg, &tx, "clusterState.set", &json!({"key": "version", "value": "3"})).unwrap();
    let v = service::handle(&conn, &cfg, &tx, "clusterState.get", &json!({"key": "version"})).unwrap();
    assert_eq!(v["value"], "3");
}

#[test]
fn cache_rule_defaults_and_config_event() {
    let (conn, cfg, tx) = setup();
    let mut rx = tx.subscribe();
    let row = service::handle(
        &conn,
        &cfg,
        &tx,
        "cacheRule.upsert",
        &json!({"pathPrefix": "  /api  ", "siteId": null, "ttlSeconds": 0, "queryMode": "bogus",
                "varyMode": "nope", "staleSeconds": 99999}),
    )
    .unwrap();
    assert!(!row["id"].as_str().unwrap().is_empty());
    assert_eq!(row["enabled"], json!(true), "缺省 enabled 应为 true");
    assert_eq!(row["pathPrefix"], "/api");
    assert_eq!(row["siteId"], "");
    assert_eq!(row["ttlSeconds"], 1, "ttl 钳到下限 1");
    assert_eq!(row["queryMode"], "all");
    assert_eq!(row["varyMode"], "strict");
    assert_eq!(row["staleSeconds"], 3600, "stale 钳到上限 3600");

    let ev = rx.try_recv().expect("cacheRule.upsert 应广播 config.changed");
    assert_eq!(ev.event, "config.changed");
    assert_eq!(ev.payload["kind"], "cacheRule");

    let id = row["id"].as_str().unwrap();
    let del = service::handle(&conn, &cfg, &tx, "cacheRule.delete", &json!({"id": id})).unwrap();
    assert_eq!(del["removed"], 1);
    let ev2 = rx.try_recv().expect("cacheRule.delete 应广播 config.changed");
    assert_eq!(ev2.payload["kind"], "cacheRule");
}

#[test]
fn migration_from_old_schema_is_idempotent() {
    let dir = std::env::temp_dir().join(format!("rp-migrate-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("old.db");
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "CREATE TABLE sites(id TEXT PRIMARY KEY,name TEXT,enabled INTEGER,listen_port INTEGER,server_names TEXT,
         target_scheme TEXT,target_host TEXT,target_port INTEGER,target_path TEXT,preserve_host INTEGER,
         cache_enabled INTEGER,cache_ttl INTEGER,created_at INTEGER,updated_at INTEGER);
         CREATE TABLE rules(id TEXT PRIMARY KEY,site_id TEXT,name TEXT,enabled INTEGER,priority INTEGER,
         match_path TEXT,match_method TEXT,action TEXT,target TEXT,status INTEGER,created_at INTEGER,updated_at INTEGER);",
    )
    .unwrap();
    drop(old);
    let conn = open(&path).unwrap();
    let cols: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('sites')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(cols.contains(&"tls_port".to_string()));
    drop(conn);
    let conn = open(&path).unwrap();
    assert!(rp_sqlite::db::migrate(&conn).is_ok(), "重复迁移应幂等");
    drop(conn);
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn app_config_types_and_legacy_password_clear() {
    let (conn, cfg, tx) = setup();
    service::handle(
        &conn,
        &cfg,
        &tx,
        "appConfig.update",
        &json!({"input": {"trafficLogSampleRate": 0.25, "consolePort": 9000, "cookieSecure": true,
                          "otaBaseUrl": "https://ota.example", "otaShareCode": "ab"}}),
    )
    .unwrap();
    let c = service::handle(&conn, &cfg, &tx, "appConfig.get", &json!({})).unwrap();
    assert_eq!(c["trafficLogSampleRate"], 0.25, "采样率应按数值返回");
    assert_eq!(c["consolePort"], 9000, "整型配置应按数值返回");
    assert_eq!(c["cookieSecure"], true, "布尔配置应按 bool 返回");
    assert_eq!(c["otaBaseUrl"], "https://ota.example");

    // 旧库 bcrypt 哈希：显式口令接管后应被清掉
    conn.execute(
        "INSERT INTO admin_user(username,salt,hash,password_hash,created_at) VALUES('admin','','','$2b$12$legacy',1)",
        [],
    )
    .unwrap();
    service::handle(
        &conn,
        &cfg,
        &tx,
        "admin.ensure",
        &json!({"username": "admin", "salt": "s2", "hash": "h2", "clear_legacy": true}),
    )
    .unwrap();
    let h = service::handle(&conn, &cfg, &tx, "admin.hash", &json!({})).unwrap();
    assert!(h["passwordHash"].is_null(), "clear_legacy 后不应再有旧哈希");
    let u = service::handle(&conn, &cfg, &tx, "auth.user", &json!({"username": "admin"})).unwrap();
    assert_eq!(u["salt"], "s2");
    assert_eq!(u["hash"], "h2");
}
