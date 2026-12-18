-- 0003 的回滚：证据层整体丢弃（短 TTL 数据，可接受）。
DROP INDEX IF EXISTS idx_traffic_detail_created;
DROP TABLE IF EXISTS traffic_detail;
ALTER TABLE waf_rules DROP COLUMN site_id;
ALTER TABLE traffic_logs DROP COLUMN rule_id;
ALTER TABLE traffic_logs DROP COLUMN ws;
