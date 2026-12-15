use rp_core::ipnet::{parse_target, Cidr, IpKey};
use rp_core::time::now_secs;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS ban(
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL UNIQUE,
  start_hex TEXT NOT NULL,
  end_hex TEXT NOT NULL,
  v6 INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  method TEXT NOT NULL DEFAULT 'drop',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  kernel INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ban_expires ON ban(expires_at);

CREATE TABLE IF NOT EXISTS whitelist(
  target TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sites(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  listen_port INTEGER NOT NULL DEFAULT 8080,
  server_names TEXT NOT NULL DEFAULT '',
  target_scheme TEXT NOT NULL DEFAULT 'https',
  target_host TEXT NOT NULL,
  target_port INTEGER NOT NULL DEFAULT 443,
  target_path TEXT NOT NULL DEFAULT '',
  tls_port INTEGER NOT NULL DEFAULT 443,
  protocols TEXT NOT NULL DEFAULT 'legacy',
  port_bindings TEXT NOT NULL DEFAULT '',
  source_path TEXT NOT NULL DEFAULT '',
  tls INTEGER NOT NULL DEFAULT 0,
  certificate_id TEXT NOT NULL DEFAULT '',
  upstream_kind TEXT NOT NULL DEFAULT 'url',
  upstream_ref TEXT NOT NULL DEFAULT '',
  identity_module_id TEXT NOT NULL DEFAULT '',
  extra_headers TEXT NOT NULL DEFAULT '{}',
  is_console INTEGER NOT NULL DEFAULT 0,
  block_exploits INTEGER NOT NULL DEFAULT 0,
  block_websocket INTEGER NOT NULL DEFAULT 0,
  http2 INTEGER NOT NULL DEFAULT 1,
  order_no INTEGER NOT NULL DEFAULT 100,
  note TEXT NOT NULL DEFAULT '',
  preserve_host INTEGER NOT NULL DEFAULT 0,
  cache_enabled INTEGER NOT NULL DEFAULT 0,
  cache_ttl INTEGER NOT NULL DEFAULT 60,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rules(
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  match_path TEXT NOT NULL DEFAULT '',
  match_method TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT 'proxy',
  target TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 0,
  mock_status INTEGER,
  mock_body TEXT,
  rewrite_patch TEXT,
  rewrite_json_patch TEXT,
  rewrite_req_body TEXT,
  scope_site_ids TEXT DEFAULT '',
  delay_ms INTEGER,
  note TEXT DEFAULT '',
  rewrite_mode TEXT NOT NULL DEFAULT 'LEGACY',
  rewrite_res_headers TEXT NOT NULL DEFAULT '{}',
  rewrite_req_headers TEXT NOT NULL DEFAULT '{}',
  rewrite_steps TEXT NOT NULL DEFAULT '[]',
  rewrite_variables TEXT NOT NULL DEFAULT '{}',
  rule_group_id TEXT NOT NULL DEFAULT '',
  user_group_scope TEXT NOT NULL DEFAULT '',
  drop_mode TEXT NOT NULL DEFAULT 'silent',
  redirect_to TEXT DEFAULT '',
  redirect_status INTEGER NOT NULL DEFAULT 302,
  override_status INTEGER,
  condition TEXT NOT NULL DEFAULT '',
  response_file TEXT,
  response_file_type TEXT,
  smart_content_type INTEGER NOT NULL DEFAULT 1,
  passthrough_mode TEXT NOT NULL DEFAULT 'inherit',
  passthrough_url TEXT NOT NULL DEFAULT '',
  passthrough_path_mode TEXT NOT NULL DEFAULT 'prefix',
  passthrough_path_prefix TEXT NOT NULL DEFAULT '',
  match_count INTEGER NOT NULL DEFAULT 0,
  exec_count INTEGER NOT NULL DEFAULT 0,
  last_match_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rules_site ON rules(site_id, priority);

CREATE TABLE IF NOT EXISTS waf_rules(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL DEFAULT 'path',
  pattern TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT 'block',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS traffic_minute(
  bucket INTEGER NOT NULL,
  site_id TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(bucket, site_id, status)
);
CREATE INDEX IF NOT EXISTS idx_traffic_bucket ON traffic_minute(bucket);

CREATE TABLE IF NOT EXISTS traffic_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  site_id TEXT NOT NULL DEFAULT '',
  blocked INTEGER NOT NULL DEFAULT 0,
  ua TEXT NOT NULL DEFAULT '',
  scheme TEXT NOT NULL DEFAULT '',
  req_headers TEXT NOT NULL DEFAULT '{}',
  req_body TEXT NOT NULL DEFAULT '',
  resp_headers TEXT NOT NULL DEFAULT '{}',
  resp_body TEXT NOT NULL DEFAULT '',
  orig_req_headers TEXT NOT NULL DEFAULT '',
  orig_req_body TEXT NOT NULL DEFAULT '',
  orig_resp_headers TEXT NOT NULL DEFAULT '',
  orig_resp_body TEXT NOT NULL DEFAULT '',
  matched_rule_id TEXT NOT NULL DEFAULT '',
  matched_rules TEXT NOT NULL DEFAULT '',
  upstream_url TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  body_is_binary INTEGER NOT NULL DEFAULT 0,
  timing_rule_ms INTEGER NOT NULL DEFAULT 0,
  timing_upstream_ms INTEGER NOT NULL DEFAULT 0,
  timing_body_ms INTEGER NOT NULL DEFAULT 0,
  req_size INTEGER NOT NULL DEFAULT 0,
  resp_size INTEGER NOT NULL DEFAULT 0,
  error_type TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  client_ip TEXT NOT NULL DEFAULT '',
  upstream_ip TEXT NOT NULL DEFAULT '',
  upstream_port INTEGER NOT NULL DEFAULT 0,
  http_version TEXT NOT NULL DEFAULT '',
  tls_version TEXT NOT NULL DEFAULT '',
  timing_dns_ms INTEGER NOT NULL DEFAULT 0,
  timing_tcp_ms INTEGER NOT NULL DEFAULT 0,
  timing_tls_ms INTEGER NOT NULL DEFAULT 0,
  timing_ttfb_ms INTEGER NOT NULL DEFAULT 0,
  timing_download_ms INTEGER NOT NULL DEFAULT 0,
  req_content_type TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  account_key TEXT NOT NULL DEFAULT '',
  device_key TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  site_name TEXT NOT NULL DEFAULT '',
  client_ip_geo TEXT NOT NULL DEFAULT '',
  listen_ip TEXT NOT NULL DEFAULT '',
  listen_port INTEGER NOT NULL DEFAULT 0,
  egress_ip TEXT NOT NULL DEFAULT '',
  egress_ip_geo TEXT NOT NULL DEFAULT '',
  upstream_ip_geo TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  crawler_score INTEGER NOT NULL DEFAULT 0,
  crawler_label TEXT NOT NULL DEFAULT '',
  crawler_manual_flag INTEGER NOT NULL DEFAULT 0,
  crawler_hits TEXT NOT NULL DEFAULT '',
  device_ids TEXT NOT NULL DEFAULT '',
  timing_inbound_tls_ms INTEGER NOT NULL DEFAULT 0,
  connection_reused INTEGER NOT NULL DEFAULT 0,
  hit_rule_ids TEXT NOT NULL DEFAULT '',
  waf_hit TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_traffic_log_ts ON traffic_log(ts);
CREATE INDEX IF NOT EXISTS idx_traffic_log_ip ON traffic_log(ip, ts);
CREATE INDEX IF NOT EXISTS idx_traffic_log_status ON traffic_log(status, ts);

CREATE TABLE IF NOT EXISTS audit_log(
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL DEFAULT '',
  source_ip TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS admin_user(
  username TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  password_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_session(
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS certificate(
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  alt_names TEXT NOT NULL DEFAULT '',
  cert_pem TEXT NOT NULL,
  key_pem TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'self_signed',
  provider TEXT NOT NULL DEFAULT 'letsencrypt',
  challenge TEXT NOT NULL DEFAULT 'dns-01',
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT NOT NULL DEFAULT '',
  dns_account_id TEXT NOT NULL DEFAULT '',
  key_type TEXT NOT NULL DEFAULT 'ec-256',
  auto_renew INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 全量迁移：旧 NestJS 业务表（bool=INTEGER，DateTime=Unix 秒，JSON=TEXT）
CREATE TABLE IF NOT EXISTS dns_account(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'cloudflare',
  api_token TEXT NOT NULL DEFAULT '', zone_id TEXT NOT NULL DEFAULT '', auto_dns INTEGER NOT NULL DEFAULT 1,
  public_ip TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS identity_module(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'none',
  config TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rule_group(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '',
  default_params TEXT NOT NULL DEFAULT '{}', priority INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crawler_path_mark(
  id TEXT PRIMARY KEY, path TEXT NOT NULL, match_type TEXT NOT NULL DEFAULT 'prefix',
  note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crawler_path ON crawler_path_mark(path);
CREATE TABLE IF NOT EXISTS managed_folder(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS managed_file(
  id TEXT PRIMARY KEY, asset_name TEXT NOT NULL UNIQUE, original_name TEXT NOT NULL, content_type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0, uploaded_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
  folder_id TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT 'files'
);
CREATE TABLE IF NOT EXISTS user_group(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ip_meta(
  ip TEXT PRIMARY KEY, tag TEXT NOT NULL DEFAULT '', whitelisted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_key(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL UNIQUE, key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER, expires_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_policy(
  id TEXT PRIMARY KEY, user_name TEXT NOT NULL UNIQUE, policy_json TEXT NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '', updated_by TEXT NOT NULL DEFAULT 'console',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS strategy_template(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'paste',
  original_json TEXT NOT NULL, draft_json TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS banned_device(
  id TEXT PRIMARY KEY, device_key TEXT NOT NULL UNIQUE, reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS proxy_session(
  id TEXT PRIMARY KEY, account_key TEXT NOT NULL DEFAULT '', user_group_id TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '', device_key TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '', auth_token TEXT NOT NULL DEFAULT '', token_hash TEXT NOT NULL DEFAULT '',
  token_seen_at INTEGER, source TEXT NOT NULL DEFAULT '', last_seen_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_config(
  id TEXT PRIMARY KEY, upstream_base TEXT NOT NULL DEFAULT '', login_expired_status INTEGER,
  login_expired_message TEXT NOT NULL DEFAULT '', console_path TEXT NOT NULL DEFAULT '/_console',
  console_enabled INTEGER NOT NULL DEFAULT 1, console_port INTEGER NOT NULL DEFAULT 0,
  default_proxy INTEGER NOT NULL DEFAULT 1, theme TEXT NOT NULL DEFAULT 'light',
  min_error_samples INTEGER NOT NULL DEFAULT 20, banned_default_method TEXT NOT NULL DEFAULT 'drop',
  ban_scope TEXT NOT NULL DEFAULT 'user', ota_base_url TEXT NOT NULL DEFAULT '', ota_share_code TEXT NOT NULL DEFAULT '',
  cookie_secure INTEGER NOT NULL DEFAULT 0, cors_origins TEXT NOT NULL DEFAULT '', trusted_proxies TEXT NOT NULL DEFAULT '',
  mask_sensitive_body INTEGER NOT NULL DEFAULT 0, mask_sensitive_headers INTEGER NOT NULL DEFAULT 0,
  waf_trusted_ips TEXT NOT NULL DEFAULT '', waf_whitelist_mode TEXT NOT NULL DEFAULT 'only',
  crawler_config TEXT NOT NULL DEFAULT '', device_lookup_enabled INTEGER NOT NULL DEFAULT 0,
  device_lookup_url TEXT NOT NULL DEFAULT '', device_lookup_param_template TEXT NOT NULL DEFAULT 'deviceId={deviceId}',
  device_lookup_protocol TEXT NOT NULL DEFAULT 'ygk', device_lookup_user_fields TEXT NOT NULL DEFAULT '',
  max_upload_bytes INTEGER NOT NULL DEFAULT 2097152, drag_press_ms INTEGER NOT NULL DEFAULT 120,
  default_upstream_folder TEXT NOT NULL DEFAULT '', unmatched_site_rule TEXT NOT NULL DEFAULT '',
  ui_density TEXT NOT NULL DEFAULT 'cozy', use_preview_engine INTEGER NOT NULL DEFAULT 0,
  engine_tier TEXT NOT NULL DEFAULT 'nest', traffic_log_sample_rate TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS page(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, folder_name TEXT NOT NULL DEFAULT '',
  route_prefix TEXT NOT NULL DEFAULT '', hosts TEXT NOT NULL DEFAULT '', index_file TEXT NOT NULL DEFAULT 'index.html',
  enabled INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS worker(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, script TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT '',
  hosts TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, exec_count INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER, timeout_ms INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_kv(
  id TEXT PRIMARY KEY, worker_name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL, UNIQUE(worker_name, key)
);
CREATE TABLE IF NOT EXISTS waf_access_rule(
  id TEXT PRIMARY KEY, list TEXT NOT NULL DEFAULT 'blacklist', kind TEXT NOT NULL DEFAULT 'cidr',
  pattern TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'drop', note TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_identity(
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL UNIQUE, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0, ips TEXT NOT NULL DEFAULT '[]', users TEXT NOT NULL DEFAULT '[]',
  last_geo TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_port(
  id TEXT PRIMARY KEY, port INTEGER NOT NULL UNIQUE, tls INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
  protocol TEXT NOT NULL DEFAULT 'http', note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1.0.0', enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_attempt(
  id TEXT PRIMARY KEY, ip TEXT NOT NULL, success INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_attempt_ip_ts ON auth_attempt(ip, ts);
CREATE TABLE IF NOT EXISTS cluster_node(
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'slave',
  token_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'offline', config_version INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER, last_error TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', version_code INTEGER NOT NULL DEFAULT 0,
  listen_addr TEXT NOT NULL DEFAULT '', stats TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cluster_state(
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cache_rule(
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL DEFAULT '', path_prefix TEXT NOT NULL DEFAULT '/', enabled INTEGER NOT NULL DEFAULT 1,
  ttl_seconds INTEGER NOT NULL DEFAULT 60, query_mode TEXT NOT NULL DEFAULT 'all', query_allow TEXT NOT NULL DEFAULT '',
  vary_mode TEXT NOT NULL DEFAULT 'strict', stale_seconds INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cache_rule_site ON cache_rule(site_id, enabled);
"#;

pub fn gen_id() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..16).map(|_| format!("{:x}", rng.gen_range(0..16u8))).collect()
}

/// 老库升级：SCHEMA 里的 CREATE TABLE IF NOT EXISTS 只能建新表，
/// 已存在的 sites/rules/certificate/traffic_log 需要逐列补字段（SQLite 支持 ADD COLUMN）。
/// 重复列报错直接忽略，保证多次启动幂等。
pub fn migrate(conn: &Connection) -> Result<(), String> {
    const ADDS: &[(&str, &str)] = &[
        ("sites", "tls_port INTEGER NOT NULL DEFAULT 443"),
        ("sites", "protocols TEXT NOT NULL DEFAULT 'legacy'"),
        ("sites", "port_bindings TEXT NOT NULL DEFAULT ''"),
        ("sites", "source_path TEXT NOT NULL DEFAULT ''"),
        ("sites", "tls INTEGER NOT NULL DEFAULT 0"),
        ("sites", "certificate_id TEXT NOT NULL DEFAULT ''"),
        ("sites", "upstream_kind TEXT NOT NULL DEFAULT 'url'"),
        ("sites", "upstream_ref TEXT NOT NULL DEFAULT ''"),
        ("sites", "identity_module_id TEXT NOT NULL DEFAULT ''"),
        ("sites", "extra_headers TEXT NOT NULL DEFAULT '{}'"),
        ("sites", "is_console INTEGER NOT NULL DEFAULT 0"),
        ("sites", "block_exploits INTEGER NOT NULL DEFAULT 0"),
        ("sites", "block_websocket INTEGER NOT NULL DEFAULT 0"),
        ("sites", "http2 INTEGER NOT NULL DEFAULT 1"),
        ("sites", "order_no INTEGER NOT NULL DEFAULT 100"),
        ("sites", "note TEXT NOT NULL DEFAULT ''"),
        ("rules", "mock_status INTEGER"),
        ("rules", "mock_body TEXT"),
        ("rules", "rewrite_patch TEXT"),
        ("rules", "rewrite_json_patch TEXT"),
        ("rules", "rewrite_req_body TEXT"),
        ("rules", "scope_site_ids TEXT NOT NULL DEFAULT ''"),
        ("rules", "delay_ms INTEGER"),
        ("rules", "note TEXT NOT NULL DEFAULT ''"),
        ("rules", "rewrite_mode TEXT NOT NULL DEFAULT 'LEGACY'"),
        ("rules", "rewrite_res_headers TEXT NOT NULL DEFAULT '{}'"),
        ("rules", "rewrite_req_headers TEXT NOT NULL DEFAULT '{}'"),
        ("rules", "rewrite_steps TEXT NOT NULL DEFAULT '[]'"),
        ("rules", "rewrite_variables TEXT NOT NULL DEFAULT '{}'"),
        ("rules", "rule_group_id TEXT NOT NULL DEFAULT ''"),
        ("rules", "user_group_scope TEXT NOT NULL DEFAULT ''"),
        ("rules", "drop_mode TEXT NOT NULL DEFAULT 'silent'"),
        ("rules", "redirect_to TEXT NOT NULL DEFAULT ''"),
        ("rules", "redirect_status INTEGER NOT NULL DEFAULT 302"),
        ("rules", "override_status INTEGER"),
        ("rules", "condition TEXT NOT NULL DEFAULT ''"),
        ("rules", "response_file TEXT"),
        ("rules", "response_file_type TEXT"),
        ("rules", "smart_content_type INTEGER NOT NULL DEFAULT 1"),
        ("rules", "passthrough_mode TEXT NOT NULL DEFAULT 'inherit'"),
        ("rules", "passthrough_url TEXT NOT NULL DEFAULT ''"),
        ("rules", "passthrough_path_mode TEXT NOT NULL DEFAULT 'prefix'"),
        ("rules", "passthrough_path_prefix TEXT NOT NULL DEFAULT ''"),
        ("rules", "match_count INTEGER NOT NULL DEFAULT 0"),
        ("rules", "exec_count INTEGER NOT NULL DEFAULT 0"),
        ("rules", "last_match_at INTEGER"),
        ("certificate", "provider TEXT NOT NULL DEFAULT 'letsencrypt'"),
        ("certificate", "challenge TEXT NOT NULL DEFAULT 'dns-01'"),
        ("certificate", "status TEXT NOT NULL DEFAULT 'pending'"),
        ("certificate", "last_error TEXT NOT NULL DEFAULT ''"),
        ("certificate", "dns_account_id TEXT NOT NULL DEFAULT ''"),
        ("admin_user", "password_hash TEXT NOT NULL DEFAULT ''"),
        ("certificate", "key_type TEXT NOT NULL DEFAULT 'ec-256'"),
        ("certificate", "auto_renew INTEGER NOT NULL DEFAULT 1"),
        ("app_config", "traffic_log_sample_rate TEXT NOT NULL DEFAULT ''"),
    ];
    // traffic_log 的扩展列从 schema 里抽出来太脆，显式列一份
    const TRAFFIC_COLS: &[&str] = &[
        "scheme TEXT NOT NULL DEFAULT ''", "req_headers TEXT NOT NULL DEFAULT '{}'", "req_body TEXT NOT NULL DEFAULT ''",
        "resp_headers TEXT NOT NULL DEFAULT '{}'", "resp_body TEXT NOT NULL DEFAULT ''",
        "orig_req_headers TEXT NOT NULL DEFAULT ''", "orig_req_body TEXT NOT NULL DEFAULT ''",
        "orig_resp_headers TEXT NOT NULL DEFAULT ''", "orig_resp_body TEXT NOT NULL DEFAULT ''",
        "matched_rule_id TEXT NOT NULL DEFAULT ''", "matched_rules TEXT NOT NULL DEFAULT ''",
        "upstream_url TEXT NOT NULL DEFAULT ''", "content_type TEXT NOT NULL DEFAULT ''",
        "body_is_binary INTEGER NOT NULL DEFAULT 0", "timing_rule_ms INTEGER NOT NULL DEFAULT 0",
        "timing_upstream_ms INTEGER NOT NULL DEFAULT 0", "timing_body_ms INTEGER NOT NULL DEFAULT 0",
        "req_size INTEGER NOT NULL DEFAULT 0", "resp_size INTEGER NOT NULL DEFAULT 0",
        "error_type TEXT NOT NULL DEFAULT ''", "error_message TEXT NOT NULL DEFAULT ''",
        "client_ip TEXT NOT NULL DEFAULT ''", "upstream_ip TEXT NOT NULL DEFAULT ''", "upstream_port INTEGER NOT NULL DEFAULT 0",
        "http_version TEXT NOT NULL DEFAULT ''", "tls_version TEXT NOT NULL DEFAULT ''",
        "timing_dns_ms INTEGER NOT NULL DEFAULT 0", "timing_tcp_ms INTEGER NOT NULL DEFAULT 0",
        "timing_tls_ms INTEGER NOT NULL DEFAULT 0", "timing_ttfb_ms INTEGER NOT NULL DEFAULT 0",
        "timing_download_ms INTEGER NOT NULL DEFAULT 0", "req_content_type TEXT NOT NULL DEFAULT ''",
        "user_name TEXT NOT NULL DEFAULT ''", "account_key TEXT NOT NULL DEFAULT ''",
        "device_key TEXT NOT NULL DEFAULT ''", "token_hash TEXT NOT NULL DEFAULT ''",
        "kind TEXT NOT NULL DEFAULT ''", "site_name TEXT NOT NULL DEFAULT ''",
        "client_ip_geo TEXT NOT NULL DEFAULT ''", "listen_ip TEXT NOT NULL DEFAULT ''", "listen_port INTEGER NOT NULL DEFAULT 0",
        "egress_ip TEXT NOT NULL DEFAULT ''", "egress_ip_geo TEXT NOT NULL DEFAULT ''", "upstream_ip_geo TEXT NOT NULL DEFAULT ''",
        "note TEXT NOT NULL DEFAULT ''", "crawler_score INTEGER NOT NULL DEFAULT 0", "crawler_label TEXT NOT NULL DEFAULT ''",
        "crawler_manual_flag INTEGER NOT NULL DEFAULT 0", "crawler_hits TEXT NOT NULL DEFAULT ''",
        "device_ids TEXT NOT NULL DEFAULT ''", "timing_inbound_tls_ms INTEGER NOT NULL DEFAULT 0",
        "connection_reused INTEGER NOT NULL DEFAULT 0", "hit_rule_ids TEXT NOT NULL DEFAULT ''", "waf_hit TEXT NOT NULL DEFAULT ''",
    ];
    let mut adds: Vec<(&str, String)> = ADDS.iter().map(|(t, c)| (*t, c.to_string())).collect();
    adds.extend(TRAFFIC_COLS.iter().map(|c| ("traffic_log", c.to_string())));
    for (table, col) in adds {
        let sql = format!("ALTER TABLE {table} ADD COLUMN {col}");
        if let Err(e) = conn.execute(&sql, []) {
            let msg = e.to_string();
            if !msg.contains("duplicate column name") {
                return Err(format!("升级表 {table} 失败：{msg}"));
            }
        }
    }
    Ok(())
}

pub fn open(path: &std::path::Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("打开数据库失败：{e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
    conn.pragma_update(None, "synchronous", "NORMAL").map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(5000)).map_err(|e| e.to_string())?;
    conn.execute_batch(SCHEMA).map_err(|e| format!("初始化表结构失败：{e}"))?;
    migrate(&conn)?;
    Ok(conn)
}

pub fn hex128(v: u128) -> String {
    format!("{v:032x}")
}

pub fn unhex128(s: &str) -> u128 {
    u128::from_str_radix(s.trim(), 16).unwrap_or(0)
}

/// 封禁行（库内形态）
#[derive(Debug, Clone)]
pub struct BanRow {
    pub id: String,
    pub target: String,
    pub start: u128,
    pub end: u128,
    pub v6: bool,
    pub reason: String,
    pub source: String,
    pub method: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub kernel: bool,
    pub created_by: String,
    pub hits: i64,
}

impl BanRow {
    pub fn to_json(&self, now: i64) -> Value {
        let active = match self.expires_at {
            None => true,
            Some(e) => e > now,
        };
        json!({
            "id": self.id,
            "target": self.target,
            "start": hex128(self.start),
            "end": hex128(self.end),
            "v6": self.v6,
            "reason": self.reason,
            "source": self.source,
            "method": self.method,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at,
            "kernel": self.kernel,
            "createdBy": self.created_by,
            "hits": self.hits,
            "active": active,
        })
    }

    pub fn cidr(&self) -> Cidr {
        Cidr { start: self.start, end: self.end, v6: self.v6, prefix: if self.v6 { 128 } else { 32 } }
    }
}

pub fn row_from_sql(r: &rusqlite::Row<'_>) -> rusqlite::Result<BanRow> {
    let start_hex: String = r.get(2)?;
    let end_hex: String = r.get(3)?;
    Ok(BanRow {
        id: r.get(0)?,
        target: r.get(1)?,
        start: unhex128(&start_hex),
        end: unhex128(&end_hex),
        v6: r.get::<_, i64>(4)? != 0,
        reason: r.get(5)?,
        source: r.get(6)?,
        method: r.get(7)?,
        created_at: r.get(8)?,
        expires_at: r.get(9)?,
        kernel: r.get::<_, i64>(10)? != 0,
        created_by: r.get(11)?,
        hits: r.get(12)?,
    })
}

pub const BAN_COLS: &str = "id,target,start_hex,end_hex,v6,reason,source,method,created_at,expires_at,kernel,created_by,hits";

pub fn list_bans(conn: &Connection, active_only: bool) -> Result<Vec<BanRow>, String> {
    let now = now_secs();
    let sql = format!(
        "SELECT {BAN_COLS} FROM ban {} ORDER BY created_at DESC",
        if active_only { "WHERE expires_at IS NULL OR expires_at > ?1" } else { "" }
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = if active_only {
        stmt.query_map(params![now], row_from_sql).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        stmt.query_map([], row_from_sql).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    Ok(rows)
}

pub fn list_whitelist(conn: &Connection) -> Result<Vec<(String, String, i64)>, String> {
    let mut stmt = conn.prepare("SELECT target, note, created_at FROM whitelist ORDER BY created_at DESC").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

pub fn whitelist_cidrs(conn: &Connection) -> Vec<Cidr> {
    list_whitelist(conn)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(t, _, _)| parse_target(&t).ok())
        .collect()
}

/// 判断目标 CIDR 是否与任一白名单段重叠（手动封禁也要拦住，避免整段误伤可信 IP）
pub fn overlaps_whitelist(target: &Cidr, wl: &[Cidr]) -> bool {
    wl.iter().any(|w| w.v6 == target.v6 && target.start <= w.end && w.start <= target.end)
}

pub fn insert_ban(
    conn: &Connection,
    target_text: &str,
    cidr: &Cidr,
    reason: &str,
    source: &str,
    method: &str,
    created_by: &str,
    expires_at: Option<i64>,
    kernel: bool,
) -> Result<(BanRow, bool), String> {
    let now = now_secs();
    let existing: Option<String> = conn
        .query_row("SELECT id FROM ban WHERE target = ?1", params![target_text], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let created = existing.is_none();
    let id = existing.clone().unwrap_or_else(gen_id);
    conn.execute(
        "INSERT INTO ban(id,target,start_hex,end_hex,v6,reason,source,method,created_at,expires_at,kernel,created_by,hits)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0)
         ON CONFLICT(target) DO UPDATE SET
           reason=excluded.reason, source=excluded.source, method=excluded.method,
           expires_at=excluded.expires_at, kernel=excluded.kernel,
           start_hex=excluded.start_hex, end_hex=excluded.end_hex, v6=excluded.v6",
        params![
            id,
            target_text,
            hex128(cidr.start),
            hex128(cidr.end),
            if cidr.v6 { 1 } else { 0 },
            reason,
            source,
            method,
            now,
            expires_at,
            if kernel { 1 } else { 0 },
            created_by,
        ],
    )
    .map_err(|e| e.to_string())?;
    let row = conn
        .query_row(
            &format!("SELECT {BAN_COLS} FROM ban WHERE target = ?1"),
            params![target_text],
            row_from_sql,
        )
        .map_err(|e| e.to_string())?;
    Ok((row, created))
}

pub fn sweep_expired(conn: &Connection) -> Result<Vec<BanRow>, String> {
    let now = now_secs();
    let mut stmt = conn
        .prepare(&format!("SELECT {BAN_COLS} FROM ban WHERE expires_at IS NOT NULL AND expires_at <= ?1"))
        .map_err(|e| e.to_string())?;
    let expired = stmt
        .query_map(params![now], row_from_sql)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM ban WHERE expires_at IS NOT NULL AND expires_at <= ?1", params![now])
        .map_err(|e| e.to_string())?;
    Ok(expired)
}

pub fn get_meta(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 把旧 Prisma 库里的封禁/白名单/站点/WAF 规则搬进新库。
/// 只做一次（meta 里记 legacy_imported），失败不影响启动。
pub fn import_legacy(conn: &Connection, legacy: &std::path::Path) -> Result<String, String> {
    if get_meta(conn, "legacy_imported").is_some() {
        return Ok("已导入过，跳过".into());
    }
    if !legacy.exists() {
        return Ok("未找到旧库，跳过".into());
    }
    let old = Connection::open_with_flags(legacy, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("打开旧库失败：{e}"))?;
    let table_exists = |name: &str| -> bool {
        old.query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
            params![name],
            |_| Ok(()),
        )
        .optional()
        .ok()
        .flatten()
        .is_some()
    };

    let mut imported_bans = 0usize;
    let mut skipped = 0usize;

    if table_exists("BannedIp") {
        let mut stmt = old
            .prepare("SELECT ip, reason, method, expiresAt FROM \"BannedIp\"")
            .map_err(|e| e.to_string())?;
        let rows: Vec<(String, Option<String>, Option<String>, rusqlite::types::Value)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        for (ip, reason, method, expires_at) in rows {
            let Ok(cidr) = parse_target(&ip) else {
                skipped += 1;
                continue;
            };
            let expires = value_to_time(&expires_at);
            let r = insert_ban(
                conn,
                &ip,
                &cidr,
                reason.as_deref().unwrap_or("旧版导入"),
                "import",
                method.as_deref().unwrap_or("drop"),
                "legacy-import",
                expires,
                false,
            );
            if r.is_ok() {
                imported_bans += 1;
            } else {
                skipped += 1;
            }
        }
    }

    let mut imported_wl = 0usize;
    if table_exists("IpMeta") {
        let mut stmt = old
            .prepare("SELECT ip, tag FROM \"IpMeta\" WHERE whitelisted = 1")
            .map_err(|e| e.to_string())?;
        let rows: Vec<(String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        for (ip, tag) in rows {
            let ok = conn.execute(
                "INSERT OR IGNORE INTO whitelist(target, note, created_at) VALUES(?1,?2,?3)",
                params![ip, tag.unwrap_or_default(), now_secs()],
            );
            if ok.is_ok() {
                imported_wl += 1;
            }
        }
    }

    let mut imported_sites = 0usize;
    if table_exists("Site") {
        let mut stmt = old
            .prepare(
                "SELECT id,name,enabled,listenPort,serverNames,targetScheme,targetHost,targetPort,targetPath,preserveHost,cacheEnabled,cacheTtl FROM \"Site\"",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<(String, String, i64, i64, String, String, String, i64, String, i64, i64, i64)> = stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?,
                    r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let now = now_secs();
        for (id, name, enabled, listen_port, names, scheme, host, port, path, preserve, cache_en, cache_ttl) in rows {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO sites(id,name,enabled,listen_port,server_names,target_scheme,target_host,target_port,target_path,preserve_host,cache_enabled,cache_ttl,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?13)",
                params![id, name, enabled, listen_port, names, scheme, host, port, path, preserve, cache_en, cache_ttl, now],
            );
            imported_sites += 1;
        }
    }

    let mut imported_waf = 0usize;
    if table_exists("WafAccessRule") {
        let mut stmt = old
            .prepare("SELECT id, list, kind, pattern, country, method, note, enabled FROM \"WafAccessRule\"")
            .map_err(|e| e.to_string())?;
        let rows: Vec<(String, String, String, String, String, String, Option<String>, i64)> = stmt
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let now = now_secs();
        for (id, list, kind, pattern, country, method, note, enabled) in rows {
            let pat = if kind == "geo" { country } else { pattern };
            let kind_norm = if kind == "geo" { "cidr" } else { "cidr" };
            let _ = conn.execute(
                "INSERT OR IGNORE INTO waf_rules(id,name,enabled,kind,pattern,action,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
                params![
                    id,
                    note.clone().unwrap_or_else(|| format!("{list} {kind}")),
                    enabled,
                    kind_norm,
                    pat,
                    if method == "drop" { "block" } else { "block" },
                    now
                ],
            );
            imported_waf += 1;
        }
    }

    let summary = format!(
        "导入完成：封禁 {imported_bans}、白名单 {imported_wl}、站点 {imported_sites}、WAF {imported_waf}、跳过 {skipped}"
    );
    // 管理员口令：旧库是 bcrypt 哈希，Rust 侧保留原哈希并用 bcrypt 校验，用户无需改密码。
    if table_exists("AdminUser") {
        if let Ok(hash) = old.query_row("SELECT passwordHash FROM \"AdminUser\" LIMIT 1", [], |r| r.get::<_, String>(0)) {
            let _ = conn.execute(
                "INSERT INTO admin_user(username,salt,hash,password_hash,created_at) VALUES('admin','','',?1,?2)
                 ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash",
                params![hash, now_secs()],
            );
        }
    }

    set_meta(conn, "legacy_imported", &summary)?;
    Ok(summary)
}

/// 旧库 DateTime 可能是 unix 毫秒整数、浮点，也可能是 ISO 文本
fn value_to_time(v: &rusqlite::types::Value) -> Option<i64> {
    use rusqlite::types::Value;
    match v {
        Value::Null => None,
        Value::Integer(i) => Some(if *i > 1_000_000_000_000 { i / 1000 } else { *i }),
        Value::Real(f) => Some(*f as i64),
        Value::Text(t) => parse_legacy_time(t),
        _ => None,
    }
}

/// 旧库 DateTime 可能是 unix 毫秒整数，也可能是 ISO 文本
fn parse_legacy_time(s: &str) -> Option<i64> {
    let t = s.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("null") {
        return None;
    }
    if let Ok(n) = t.parse::<i64>() {
        return Some(if n > 1_000_000_000_000 { n / 1000 } else { n });
    }
    // 简易 ISO 解析：YYYY-MM-DD[T ]HH:MM:SS(.sss)(Z)
    let bytes = t.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> { t.get(a..b)?.parse::<i64>().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, s) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    Some(days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s)
}

/// 公历日期 → 1970-01-01 起的天数（Howard Hinnant 算法）
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub fn target_from_parts(start: u128, end: u128, v6: bool) -> Cidr {
    Cidr { start, end, v6, prefix: if v6 { 128 } else { 32 } }
}

pub fn parse_ip_key(s: &str) -> Option<IpKey> {
    IpKey::parse(s)
}
