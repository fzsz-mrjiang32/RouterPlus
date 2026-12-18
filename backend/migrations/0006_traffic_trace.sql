-- 流量透明化（P2）：一条摘要要能回答「谁进来 → 经过谁 → 去哪 → 怎么回」。
-- 新增列全部带默认值，旧数据读出来是空/0/bypass，不会破坏已有查询。
ALTER TABLE traffic_logs ADD COLUMN proxy_addr   TEXT    NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN tls_version  TEXT    NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN cache_status TEXT    NOT NULL DEFAULT 'bypass';
ALTER TABLE traffic_logs ADD COLUMN compressed   TEXT    NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN upstream_ms  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE traffic_logs ADD COLUMN trace_id     TEXT    NOT NULL DEFAULT '';

-- 按追踪号回查同一次请求的摘要与证据
CREATE INDEX idx_traffic_trace ON traffic_logs(trace_id);
