-- 0008 的回滚：删索引后删列。
DROP INDEX IF EXISTS idx_traffic_replayed;
ALTER TABLE traffic_logs DROP COLUMN replayed_from;
