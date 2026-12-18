-- 流量回放（P5.3）：记录这条流量是从哪一条重放出来的。
-- NULL = 正常请求；非 NULL = 由 /api/traffic/{id}/replay 触发。
ALTER TABLE traffic_logs ADD COLUMN replayed_from INTEGER;
CREATE INDEX idx_traffic_replayed ON traffic_logs(replayed_from);
