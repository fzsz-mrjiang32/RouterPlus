-- 安全硬化：会话令牌只存哈希、账号加角色、外部系统用带 scope 的 API Key。

-- 会话令牌改为存 sha256，库被读走也无法直接冒用会话。
-- 旧表里的明文令牌无法自动迁移成哈希（哈希后无法再拿到原文），直接重建：
-- 升级后所有人需要重新登录一次，这是刻意的取舍。
DROP TABLE IF EXISTS sessions;
CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT    NOT NULL DEFAULT '',
  ua         TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- 角色：admin 可写，viewer 只读
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin';

-- API Key：只在创建时返回一次明文，库里存 sha256 与展示用前缀
CREATE TABLE api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  prefix       TEXT    NOT NULL,
  key_hash     TEXT    NOT NULL UNIQUE,
  scopes       TEXT    NOT NULL DEFAULT '[]',
  enabled      INTEGER NOT NULL DEFAULT 1,
  expires_at   INTEGER,
  last_used_at INTEGER,
  created_at   INTEGER NOT NULL
);