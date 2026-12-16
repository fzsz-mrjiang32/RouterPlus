-- RouterPlus++ 新后端初始 schema（单库 SQLite）。
-- 约定：时间戳一律为 Unix 秒（INTEGER）；布尔用 0/1；列表/对象用 JSON 文本。

-- ── 账号与会话 ───────────────────────────────────────────────
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  password_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  token      TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- ── 站点（Host → 上游）───────────────────────────────────────
CREATE TABLE sites (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT    NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  listen_port     INTEGER,                    -- NULL = 任意端口
  server_names    TEXT    NOT NULL DEFAULT '[]',
  upstream_scheme TEXT    NOT NULL DEFAULT 'http',
  upstream_host   TEXT    NOT NULL,
  upstream_port   INTEGER NOT NULL DEFAULT 80,
  upstream_path   TEXT    NOT NULL DEFAULT '',
  cache_enabled   INTEGER NOT NULL DEFAULT 0,
  cache_ttl       INTEGER NOT NULL DEFAULT 60,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ── 规则（method + 路径前缀 → 动作）──────────────────────────
CREATE TABLE rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id      INTEGER REFERENCES sites(id) ON DELETE CASCADE, -- NULL = 全局
  name         TEXT    NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  priority     INTEGER NOT NULL DEFAULT 100,
  match_method TEXT    NOT NULL DEFAULT '*',
  match_path   TEXT    NOT NULL DEFAULT '',
  action       TEXT    NOT NULL DEFAULT 'proxy',               -- block | redirect | mock | proxy
  target       TEXT    NOT NULL DEFAULT '',                    -- redirect: 地址；mock: 响应体；proxy: 上游 URL
  status       INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- ── WAF（ip / path / ua / query）──────────────────────────────
CREATE TABLE waf_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  kind       TEXT    NOT NULL DEFAULT 'path',
  pattern    TEXT    NOT NULL,
  action     TEXT    NOT NULL DEFAULT 'block',
  created_at INTEGER NOT NULL
);

-- ── 封禁 ─────────────────────────────────────────────────────
CREATE TABLE bans (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  target     TEXT    NOT NULL UNIQUE,           -- 单个 IP 或 CIDR
  reason     TEXT    NOT NULL DEFAULT '',
  source     TEXT    NOT NULL DEFAULT 'manual',
  method     TEXT    NOT NULL DEFAULT 'status403', -- drop | status403
  hits       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

-- ── 证书（TLS 终止）──────────────────────────────────────────
CREATE TABLE certs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  domain     TEXT    NOT NULL,
  alt_names  TEXT    NOT NULL DEFAULT '[]',
  cert_pem   TEXT    NOT NULL,
  key_pem    TEXT    NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

-- ── 流量明细与分钟聚合 ───────────────────────────────────────
CREATE TABLE traffic_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  ip          TEXT    NOT NULL,
  method      TEXT    NOT NULL,
  host        TEXT    NOT NULL,
  path        TEXT    NOT NULL,
  query       TEXT    NOT NULL DEFAULT '',
  status      INTEGER NOT NULL,
  bytes_in    INTEGER NOT NULL DEFAULT 0,
  bytes_out   INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  site_id     INTEGER,
  blocked     INTEGER NOT NULL DEFAULT 0,
  ua          TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX idx_traffic_ts ON traffic_logs(ts DESC);

CREATE TABLE traffic_agg (
  minute       INTEGER NOT NULL,
  site_id      INTEGER NOT NULL DEFAULT 0,
  status_class INTEGER NOT NULL,                -- 2/3/4/5
  requests     INTEGER NOT NULL DEFAULT 0,
  bytes_in     INTEGER NOT NULL DEFAULT 0,
  bytes_out    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (minute, site_id, status_class)
);

-- ── 设置与元数据 ─────────────────────────────────────────────
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL                            -- JSON
);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
