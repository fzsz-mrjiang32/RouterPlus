use rp_core::config::Config;
use rp_core::rpc::RpcEvent;
use rp_sqlite::db::{self, SCHEMA};
use rp_sqlite::service;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::broadcast;

fn setup() -> (Connection, Config, broadcast::Sender<RpcEvent>) {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    let mut cfg = Config::default();
    cfg.ban.default_ttl_secs = 600;
    cfg.ban.max_ttl_secs = 86400;
    let (tx, _) = broadcast::channel(64);
    (conn, cfg, tx)
}

#[test]
fn add_single_ban_and_check() {
    let (conn, cfg, tx) = setup();
    let out = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "1.2.3.4", "reason": "扫描"})).unwrap();
    assert_eq!(out["ban"]["target"], "1.2.3.4");
    assert_eq!(out["created"], true);
    assert_eq!(out["entries"], json!(["1.2.3.4"]));

    let chk = service::handle(&conn, &cfg, &tx, "ban.check", &json!({"ip": "1.2.3.4"})).unwrap();
    assert_eq!(chk["banned"], true);
    let chk2 = service::handle(&conn, &cfg, &tx, "ban.check", &json!({"ip": "1.2.3.5"})).unwrap();
    assert_eq!(chk2["banned"], false);
}

#[test]
fn add_cidr_normalizes_and_splits_range() {
    let (conn, cfg, tx) = setup();
    let out = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "1.2.3.9/24"})).unwrap();
    assert_eq!(out["ban"]["target"], "1.2.3.0/24");

    let r = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "9.9.9.10-9.9.9.13"})).unwrap();
    assert_eq!(r["entries"], json!(["9.9.9.10/31", "9.9.9.12/31"]));
    assert_eq!(r["ban"]["target"], "9.9.9.10-9.9.9.13");
}

#[test]
fn duplicate_target_extends_expiry() {
    let (conn, cfg, tx) = setup();
    let a = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "5.6.7.8", "ttl_secs": 60})).unwrap();
    let exp_a = a["ban"]["expiresAt"].as_i64().unwrap();
    let b = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "5.6.7.8", "ttl_secs": 3600, "reason": "二次"})).unwrap();
    assert_eq!(b["created"], false);
    assert!(b["ban"]["expiresAt"].as_i64().unwrap() > exp_a);
    assert_eq!(b["ban"]["reason"], "二次");
    let list = service::handle(&conn, &cfg, &tx, "ban.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
}

#[test]
fn permanent_ban_with_zero_ttl() {
    let (conn, cfg, tx) = setup();
    let out = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "8.8.4.4", "ttl_secs": 0})).unwrap();
    assert!(out["ban"]["expiresAt"].is_null());
    // 过期清扫不应删掉永久封禁
    let swept = service::handle(&conn, &cfg, &tx, "ban.sweep", &json!({})).unwrap();
    assert_eq!(swept["removed"], 0);
}

#[test]
fn ttl_clamped_to_max() {
    let (conn, cfg, tx) = setup();
    let out = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "4.4.4.4", "ttl_secs": 9999999})).unwrap();
    let exp = out["ban"]["expiresAt"].as_i64().unwrap();
    let created = out["ban"]["createdAt"].as_i64().unwrap();
    assert!(exp - created <= 86400);
}

#[test]
fn whitelist_blocks_overlapping_manual_ban() {
    let (conn, cfg, tx) = setup();
    service::handle(&conn, &cfg, &tx, "whitelist.add", &json!({"target": "10.0.0.0/8"})).unwrap();
    let err = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "10.1.2.3"})).unwrap_err();
    assert!(err.contains("白名单"));
    // 不重叠的段仍然可封
    assert!(service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "11.0.0.0/8"})).is_ok());
}

#[test]
fn auto_ban_rejects_protected_and_cidr() {
    let (conn, cfg, tx) = setup();
    let e1 = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "192.168.1.5", "source": "behavior"})).unwrap_err();
    assert!(e1.contains("受保护"));
    let e2 = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "1.2.3.0/24", "source": "behavior"})).unwrap_err();
    assert!(e2.contains("单个 IP"));
    // 自动封禁普通公网 IP 正常
    let ok = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "45.33.32.156", "source": "waf"})).unwrap();
    assert_eq!(ok["ban"]["source"], "waf");
}

#[test]
fn add_many_reports_partial_failure() {
    let (conn, cfg, tx) = setup();
    let out = service::handle(
        &conn,
        &cfg,
        &tx,
        "ban.add_many",
        &json!({"targets": ["1.1.1.1", "bad-ip", "2.2.2.0/24"], "source": "manual"}),
    )
    .unwrap();
    assert_eq!(out["added"].as_array().unwrap().len(), 2);
    assert_eq!(out["failed"].as_array().unwrap().len(), 1);
    assert_eq!(out["failed"][0]["target"], "bad-ip");
}

#[test]
fn sweep_removes_expired_only() {
    let (conn, cfg, tx) = setup();
    // 直接插入一条已过期的
    conn.execute(
        "INSERT INTO ban(id,target,start_hex,end_hex,v6,reason,source,method,created_at,expires_at,kernel,created_by,hits)
         VALUES('x','3.3.3.3',?1,?1,0,'old','manual','drop',0,1,0,'',0)",
        rusqlite::params![db::hex128(0x03030303)],
    )
    .unwrap();
    service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "3.3.3.4", "ttl_secs": 3600})).unwrap();
    let swept = service::handle(&conn, &cfg, &tx, "ban.sweep", &json!({})).unwrap();
    assert_eq!(swept["removed"], 1);
    assert_eq!(swept["targets"][0], "3.3.3.3");
    let list = service::handle(&conn, &cfg, &tx, "ban.list", &json!({"active_only": true})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
}

#[test]
fn ban_event_broadcast_on_mutation() {
    let (conn, cfg, tx) = setup();
    let mut rx = tx.subscribe();
    service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "7.7.7.7"})).unwrap();
    let ev = rx.try_recv().unwrap();
    assert_eq!(ev.event, "ban.changed");
    service::handle(&conn, &cfg, &tx, "ban.remove", &json!({"target": "7.7.7.7"})).unwrap();
    assert_eq!(rx.try_recv().unwrap().event, "ban.changed");
    service::handle(&conn, &cfg, &tx, "whitelist.add", &json!({"target": "9.9.9.9"})).unwrap();
    assert_eq!(rx.try_recv().unwrap().event, "ban.changed");
}

#[test]
fn traffic_flush_and_stats() {
    let (conn, cfg, tx) = setup();
    let bucket = rp_core::time::now_secs() / 60;
    service::handle(
        &conn,
        &cfg,
        &tx,
        "traffic.flush",
        &json!({"items": [
            {"bucket": bucket, "site_id": "s1", "status": 200, "requests": 10, "bytes_in": 100, "bytes_out": 1000, "blocked": 0},
            {"bucket": bucket, "site_id": "s1", "status": 404, "requests": 5, "bytes_in": 50, "bytes_out": 200, "blocked": 0}
        ]}),
    )
    .unwrap();
    // 再刷一次同样的数据，应累加而不是覆盖
    service::handle(
        &conn,
        &cfg,
        &tx,
        "traffic.flush",
        &json!({"items": [{"bucket": bucket, "site_id": "s1", "status": 200, "requests": 10, "bytes_in": 100, "bytes_out": 1000, "blocked": 0}]}),
    )
    .unwrap();
    let stats = service::handle(&conn, &cfg, &tx, "traffic.stats", &json!({"minutes": 60})).unwrap();
    assert_eq!(stats["totals"]["requests"], 25);
    assert_eq!(stats["totals"]["bytesOut"], 2200);
    assert_eq!(stats["byStatus"][0]["requests"], 20);
}

#[test]
fn site_rule_waf_crud() {
    let (conn, cfg, tx) = setup();
    let site = service::handle(
        &conn,
        &cfg,
        &tx,
        "site.upsert",
        &json!({"name": "demo", "targetHost": "example.com", "targetPort": 443, "serverNames": "a.test,b.test"}),
    )
    .unwrap();
    let id = site["id"].as_str().unwrap().to_string();
    assert_eq!(site["targetScheme"], "https");
    let list = service::handle(&conn, &cfg, &tx, "site.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);

    let rule = service::handle(
        &conn,
        &cfg,
        &tx,
        "rule.upsert",
        &json!({"siteId": id, "name": "block-admin", "matchPath": "/admin", "action": "block", "priority": 10}),
    )
    .unwrap();
    assert_eq!(rule["action"], "block");
    assert_eq!(rule["priority"], 10);

    let waf = service::handle(
        &conn,
        &cfg,
        &tx,
        "waf.upsert",
        &json!({"name": "bad-ua", "kind": "ua", "pattern": "sqlmap", "action": "block"}),
    )
    .unwrap();
    assert_eq!(waf["pattern"], "sqlmap");
    // CIDR 规则必须能解析，否则拒绝
    assert!(service::handle(&conn, &cfg, &tx, "waf.upsert", &json!({"name": "x", "kind": "cidr", "pattern": "not-cidr"})).is_err());

    service::handle(&conn, &cfg, &tx, "site.delete", &json!({"id": id})).unwrap();
    assert_eq!(service::handle(&conn, &cfg, &tx, "site.list", &json!({})).unwrap()["items"].as_array().unwrap().len(), 0);
}

#[test]
fn audit_and_session() {
    let (conn, cfg, tx) = setup();
    service::handle(&conn, &cfg, &tx, "audit.add", &json!({"action": "ban.add", "target": "1.2.3.4", "operator": "admin"})).unwrap();
    let logs = service::handle(&conn, &cfg, &tx, "audit.list", &json!({"limit": 10})).unwrap();
    assert_eq!(logs["items"][0]["action"], "ban.add");

    service::handle(&conn, &cfg, &tx, "admin.ensure", &json!({"username": "admin", "salt": "aa", "hash": "bb"})).unwrap();
    let u = service::handle(&conn, &cfg, &tx, "auth.user", &json!({"username": "admin"})).unwrap();
    assert_eq!(u["salt"], "aa");
    let s = service::handle(&conn, &cfg, &tx, "session.create", &json!({"username": "admin"})).unwrap();
    let token = s["token"].as_str().unwrap().to_string();
    let v = service::handle(&conn, &cfg, &tx, "session.verify", &json!({"token": token})).unwrap();
    assert_eq!(v["username"], "admin");
    service::handle(&conn, &cfg, &tx, "session.delete", &json!({"token": token})).unwrap();
    assert!(service::handle(&conn, &cfg, &tx, "session.verify", &json!({"token": token})).is_err());
}

#[test]
fn legacy_import_reads_prisma_tables() {
    let dir = std::env::temp_dir().join(format!("rp-legacy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let legacy_path = dir.join("legacy.db");
    {
        let old = Connection::open(&legacy_path).unwrap();
        old.execute_batch(
            r#"
            CREATE TABLE "BannedIp" (id TEXT PRIMARY KEY, ip TEXT, reason TEXT, method TEXT, createdAt DATETIME, expiresAt DATETIME);
            CREATE TABLE "IpMeta" (ip TEXT PRIMARY KEY, tag TEXT, whitelisted BOOLEAN);
            CREATE TABLE "Site" (id TEXT PRIMARY KEY, name TEXT, enabled BOOLEAN, listenPort INTEGER, serverNames TEXT,
              targetScheme TEXT, targetHost TEXT, targetPort INTEGER, targetPath TEXT, preserveHost BOOLEAN,
              cacheEnabled BOOLEAN, cacheTtl INTEGER);
            CREATE TABLE "WafAccessRule" (id TEXT PRIMARY KEY, list TEXT, kind TEXT, pattern TEXT, country TEXT, method TEXT, note TEXT, enabled BOOLEAN);
            INSERT INTO "BannedIp" VALUES('b1','1.2.3.4','扫描','drop','2026-01-01T00:00:00.000Z', NULL);
            INSERT INTO "BannedIp" VALUES('b2','5.6.7.0/24','段封','status403','2026-01-01T00:00:00.000Z', 1900000000000);
            INSERT INTO "IpMeta" VALUES('8.8.8.8','dns',1);
            INSERT INTO "Site" VALUES('s1','旧站',1,8080,'a.test','https','example.com',443,'',0,0,60);
            INSERT INTO "WafAccessRule" VALUES('w1','blacklist','cidr','9.9.9.0/24','','drop','坏段',1);
            "#,
        )
        .unwrap();
    }
    let (conn, cfg, tx) = setup();
    let note = db::import_legacy(&conn, &legacy_path).unwrap();
    assert!(note.contains("封禁 2"), "{note}");
    let bans = service::handle(&conn, &cfg, &tx, "ban.list", &json!({"active_only": false})).unwrap();
    assert_eq!(bans["items"].as_array().unwrap().len(), 2);
    let wl = service::handle(&conn, &cfg, &tx, "whitelist.list", &json!({})).unwrap();
    assert_eq!(wl["items"][0]["target"], "8.8.8.8");
    let sites = service::handle(&conn, &cfg, &tx, "site.list", &json!({})).unwrap();
    assert_eq!(sites["items"][0]["name"], "旧站");
    let waf = service::handle(&conn, &cfg, &tx, "waf.list", &json!({})).unwrap();
    assert_eq!(waf["items"][0]["pattern"], "9.9.9.0/24");
    // 二次导入应跳过
    let note2 = db::import_legacy(&conn, &legacy_path).unwrap();
    assert!(note2.contains("跳过"));
    let _ = std::fs::remove_dir_all(&dir);
}
