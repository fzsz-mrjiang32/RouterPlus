use rp_core::config::Config;
use rp_core::rpc::RpcEvent;
use rp_core::tls::generate_self_signed;
use rp_sqlite::backup;
use rp_sqlite::db::SCHEMA;
use rp_sqlite::service;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::broadcast;

fn setup() -> (Connection, Config, broadcast::Sender<RpcEvent>) {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    let (tx, _) = broadcast::channel(32);
    (conn, Config::default(), tx)
}

#[test]
fn snapshot_export_preview_restore_roundtrip() {
    let (conn, cfg, tx) = setup();
    // 造一条站点 + 一条规则 + 一条自签证书
    service::handle(&conn, &cfg, &tx, "site.upsert", &json!({
        "id": "site-1", "name": "测试站", "enabled": true,
        "serverNames": "a.example.com", "targetHost": "127.0.0.1", "targetPort": 8080
    })).unwrap();
    service::handle(&conn, &cfg, &tx, "rule.upsert", &json!({
        "id": "rule-1", "name": "拦截", "matchPath": "/admin", "action": "block"
    })).unwrap();
    let g = generate_self_signed("a.example.com", &[], 30).unwrap();
    service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({
        "id": "cert-1", "domain": "a.example.com", "certPem": g.cert_pem, "keyPem": g.key_pem
    })).unwrap();

    // 导出（明文快照）
    let snapshot = backup::export_snapshot(&conn).unwrap();
    assert_eq!(snapshot["version"], 2);
    let data = snapshot["data"].as_object().unwrap();
    assert_eq!(data["site"].as_array().unwrap().len(), 1);
    assert_eq!(data["rule"].as_array().unwrap().len(), 1);
    // 证书私钥已脱敏
    let cert = &data["certificate"].as_array().unwrap()[0];
    assert!(cert["keyPem"].is_null());
    assert_eq!(cert["keyPemRedacted"], json!(true));

    // 清空后恢复
    conn.execute("DELETE FROM sites", []).unwrap();
    conn.execute("DELETE FROM rules", []).unwrap();
    conn.execute("DELETE FROM certificate", []).unwrap();
    let res = backup::restore_snapshot(&conn, &snapshot, true).unwrap();
    assert!(res["totalWritten"].as_i64().unwrap() >= 3, "{res}");

    let sites: i64 = conn.query_row("SELECT COUNT(*) FROM sites", [], |r| r.get(0)).unwrap();
    let rules: i64 = conn.query_row("SELECT COUNT(*) FROM rules", [], |r| r.get(0)).unwrap();
    assert_eq!(sites, 1);
    assert_eq!(rules, 1);
    // 证书私钥脱敏字段在恢复时被跳过 —— 证书行会因为缺 keyPem 校验失败而不写，这是预期的安全行为
    let certs: i64 = conn.query_row("SELECT COUNT(*) FROM certificate", [], |r| r.get(0)).unwrap();
    assert_eq!(certs, 0, "脱敏的私钥不应被空值覆盖写入");
}

#[test]
fn snapshot_preview_counts() {
    let (conn, cfg, tx) = setup();
    service::handle(&conn, &cfg, &tx, "site.upsert", &json!({"id": "s1", "name": "x", "targetHost": "127.0.0.1"})).unwrap();
    let snapshot = backup::export_snapshot(&conn).unwrap();
    let preview = backup::preview_snapshot(&snapshot).unwrap();
    let site_count = preview["counts"].as_array().unwrap().iter()
        .find(|c| c["table"] == "site").unwrap()["rows"].as_i64().unwrap();
    assert_eq!(site_count, 1);
}

#[test]
fn encrypted_envelope_roundtrip_via_rpc() {
    let (conn, cfg, tx) = setup();
    service::handle(&conn, &cfg, &tx, "site.upsert", &json!({"id": "s1", "name": "加密站", "targetHost": "127.0.0.1"})).unwrap();
    let envelope = service::handle(&conn, &cfg, &tx, "backup.export", &json!({"passphrase": "secret"})).unwrap();
    let text = envelope.as_str().unwrap();
    assert!(text.len() > 100, "信封应是 base64 文本");

    let preview = service::handle(&conn, &cfg, &tx, "backup.preview", &json!({"passphrase": "secret", "payload": text})).unwrap();
    assert_eq!(preview["version"], 2);
    // 错误口令必须失败
    assert!(service::handle(&conn, &cfg, &tx, "backup.preview", &json!({"passphrase": "wrong", "payload": text})).is_err());
}

#[test]
fn config_export_decrypt_roundtrip() {
    let (conn, cfg, tx) = setup();
    let env = service::handle(&conn, &cfg, &tx, "config.export", &json!({"passphrase": "pw"})).unwrap();
    let text = env.as_str().unwrap();
    let plain = service::handle(&conn, &cfg, &tx, "config.decrypt", &json!({"passphrase": "pw", "payload": text})).unwrap();
    assert!(plain.get("config").is_some());
}
