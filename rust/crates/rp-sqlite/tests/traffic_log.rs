use rp_core::config::Config;
use rp_core::rpc::RpcEvent;
use rp_core::time::now_secs;
use rp_sqlite::db::SCHEMA;
use rp_sqlite::service;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::broadcast;

fn setup() -> (Connection, Config, broadcast::Sender<RpcEvent>) {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA).unwrap();
    let (tx, _) = broadcast::channel(64);
    (conn, Config::default(), tx)
}

fn row(ts: i64, ip: &str, status: i64, blocked: i64) -> serde_json::Value {
    json!({
        "ts": ts, "ip": ip, "method": "GET", "host": "a.test",
        "path": "/ok", "query": "x=1", "status": status, "bytesIn": 100,
        "bytesOut": 200, "durationMs": 12, "siteId": "s1",
        "blocked": blocked, "ua": "test",
    })
}

#[test]
fn traffic_log_insert_query_and_filters() {
    let (conn, cfg, tx) = setup();
    let now = now_secs();
    let items = json!([
        row(now, "1.2.3.4", 200, 0),
        row(now - 1, "1.2.3.5", 403, 1),
        row(now - 2, "9.9.9.9", 404, 0),
    ]);
    let out = service::handle(&conn, &cfg, &tx, "traffic.log", &json!({"items": items})).unwrap();
    assert_eq!(out["logged"], 3);

    let all = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"minutes": 60})).unwrap();
    assert_eq!(all["total"], 3);
    assert_eq!(all["items"].as_array().unwrap().len(), 3);
    assert_eq!(all["items"][0]["ip"], "1.2.3.4", "默认按时间倒序");

    let blocked = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"blocked": true})).unwrap();
    assert_eq!(blocked["total"], 1);
    assert_eq!(blocked["items"][0]["ip"], "1.2.3.5");

    let ip = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"ip": "9.9.9"})).unwrap();
    assert_eq!(ip["total"], 1);

    let kw = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"keyword": "x=1"})).unwrap();
    assert_eq!(kw["total"], 3, "关键字命中 query");

    let paged = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"limit": 2, "offset": 1})).unwrap();
    assert_eq!(paged["total"], 3);
    assert_eq!(paged["items"].as_array().unwrap().len(), 2);

    let old = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"minutes": 0})).unwrap();
    assert_eq!(old["total"], 3, "minutes=0 夹取为 1");
}

#[test]
fn ban_hits_are_written_back() {
    let (conn, cfg, tx) = setup();
    let added = service::handle(&conn, &cfg, &tx, "ban.add", &json!({"target": "1.2.3.4"})).unwrap();
    let id = added["ban"]["id"].as_str().unwrap();
    let out = service::handle(
        &conn,
        &cfg,
        &tx,
        "ban.hits",
        &json!({"items": [{"id": id, "hits": 7}, {"id": "missing", "hits": 3}]}),
    )
    .unwrap();
    assert_eq!(out["updated"], 1);

    let list = service::handle(&conn, &cfg, &tx, "ban.list", &json!({})).unwrap();
    assert_eq!(list["items"][0]["hits"], 7);
}

#[test]
fn sweep_prunes_old_traffic_logs() {
    let (conn, mut cfg, tx) = setup();
    cfg.sqlite.traffic_log_retention_days = 1;
    let now = now_secs();
    service::handle(
        &conn,
        &cfg,
        &tx,
        "traffic.log",
        &json!({"items": [row(now, "1.1.1.1", 200, 0), row(now - 200_000, "2.2.2.2", 200, 0)]}),
    )
    .unwrap();
    let out = service::handle(&conn, &cfg, &tx, "ban.sweep", &json!({})).unwrap();
    assert_eq!(out["logsRemoved"], 1);
    let left = service::handle(&conn, &cfg, &tx, "traffic.logs", &json!({"minutes": 10000})).unwrap();
    assert_eq!(left["total"], 1);
}
