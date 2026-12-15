use rp_core::config::Config;
use rp_core::rpc::RpcEvent;
use rp_core::tls::generate_self_signed;
use rp_sqlite::db::SCHEMA;
use rp_sqlite::service;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::broadcast;

fn setup() -> (Connection, Config, broadcast::Sender<RpcEvent>, broadcast::Receiver<RpcEvent>) {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    let (tx, rx) = broadcast::channel(32);
    (conn, Config::default(), tx, rx)
}

fn self_signed(domain: &str, alts: &[&str]) -> (String, String) {
    let alt: Vec<String> = alts.iter().map(|s| s.to_string()).collect();
    let g = generate_self_signed(domain, &alt, 30).unwrap();
    (g.cert_pem, g.key_pem)
}

#[test]
fn upsert_list_delete_with_events() {
    let (conn, cfg, tx, mut rx) = setup();
    let (cert_pem, key_pem) = self_signed("example.com", &["www.example.com"]);
    let row = service::handle(
        &conn,
        &cfg,
        &tx,
        "cert.upsert",
        &json!({"domain": "example.com", "certPem": cert_pem, "keyPem": key_pem, "source": "self_signed"}),
    )
    .unwrap();
    assert_eq!(row["domain"], "example.com");
    assert_eq!(row["altNames"], json!(["www.example.com"]));
    assert!(row["expiresAt"].as_i64().unwrap() > 0);
    let ev = rx.try_recv().unwrap();
    assert_eq!(ev.event, "config.changed");
    assert_eq!(ev.payload["kind"], "cert");

    let list = service::handle(&conn, &cfg, &tx, "cert.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    let id = row["id"].as_str().unwrap().to_string();

    let del = service::handle(&conn, &cfg, &tx, "cert.delete", &json!({"id": id})).unwrap();
    assert_eq!(del["removed"], 1);
    assert_eq!(rx.try_recv().unwrap().payload["kind"], "cert");
    let list = service::handle(&conn, &cfg, &tx, "cert.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 0);
}

#[test]
fn same_domain_replaces_in_place() {
    let (conn, cfg, tx, _rx) = setup();
    let (c1, k1) = self_signed("a.test", &[]);
    let first = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"domain": "a.test", "certPem": c1, "keyPem": k1})).unwrap();
    let (c2, k2) = self_signed("a.test", &["www.a.test"]);
    let second = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"domain": "a.test", "certPem": c2, "keyPem": k2})).unwrap();
    assert_eq!(first["id"], second["id"], "同域名重复上传应覆盖同一条记录");
    assert_eq!(second["altNames"], json!(["www.a.test"]));
    let list = service::handle(&conn, &cfg, &tx, "cert.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
}

#[test]
fn invalid_or_mismatched_pem_is_rejected() {
    let (conn, cfg, tx, _rx) = setup();
    let (c1, _k1) = self_signed("a.test", &[]);
    let (_, k2) = self_signed("b.test", &[]);
    let err = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"domain": "a.test", "certPem": c1, "keyPem": k2})).unwrap_err();
    assert!(err.contains("不匹配"), "{err}");
    let err = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"domain": "a.test", "certPem": "junk", "keyPem": "junk"})).unwrap_err();
    assert!(!err.is_empty());
    let err = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"certPem": c1, "keyPem": k2})).unwrap_err();
    assert!(err.contains("domain"), "{err}");
    let list = service::handle(&conn, &cfg, &tx, "cert.list", &json!({})).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 0, "校验失败不能写库");
}

#[test]
fn default_cert_uses_star_domain() {
    let (conn, cfg, tx, _rx) = setup();
    let (c, k) = self_signed("fallback.test", &[]);
    let row = service::handle(&conn, &cfg, &tx, "cert.upsert", &json!({"domain": "*", "certPem": c, "keyPem": k})).unwrap();
    assert_eq!(row["domain"], "*");
    assert_eq!(row["altNames"], json!([]));
    // 用库里的记录重建证书表：默认证书应能兜住任意 SNI
    let records: Vec<rp_core::tls::CertRecord> = vec![serde_json::from_value(row).unwrap()];
    let (store, warn) = rp_core::tls::CertStore::build(&records, 0);
    assert!(warn.is_empty(), "{warn:?}");
    assert!(store.resolve(Some("whatever.test")).is_some());
}
