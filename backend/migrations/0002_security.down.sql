-- 0002 的回滚：删除 API Key 与哈希会话，恢复 0001 的明文会话表结构。
-- 注意：回滚会丢失所有会话（本来也需要重新登录），并恢复 users.role 之前的状态。
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS sessions;
CREATE TABLE sessions (
  token      TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
ALTER TABLE users DROP COLUMN role;
