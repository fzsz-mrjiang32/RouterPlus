-- 证据层（契约 C6.1/C6.3）：摘要照旧写 traffic_logs；请求/响应内容单独放 traffic_detail，
-- 按采样率写入、短 TTL 清理，避免把 68 列只写 14 列的历史重演。

-- 这条请求命中了哪条规则（NULL = 没命中）
ALTER TABLE traffic_logs ADD COLUMN rule_id INTEGER;
-- 是否是 WebSocket/Upgrade 会话（1 = 是；时长按断开时间算）
ALTER TABLE traffic_logs ADD COLUMN ws INTEGER NOT NULL DEFAULT 0;

-- WAF 支持站点范围：NULL = 全局（所有站点继承）
ALTER TABLE waf_rules ADD COLUMN site_id INTEGER;

CREATE TABLE traffic_detail (
  traffic_id   INTEGER PRIMARY KEY REFERENCES traffic_logs(id) ON DELETE CASCADE,
  req_headers  TEXT    NOT NULL DEFAULT '[]',
  resp_headers TEXT    NOT NULL DEFAULT '[]',
  resp_body    TEXT    NOT NULL DEFAULT '',
  timings      TEXT    NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_traffic_detail_created ON traffic_detail(created_at);