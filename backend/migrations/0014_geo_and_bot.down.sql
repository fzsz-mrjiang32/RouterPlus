-- 0014 的回滚：缓存表整表删除，摘要层三列就地删掉（数据不保留，回滚即失去地理/评分信息）。
DROP INDEX IF EXISTS idx_geo_cache_updated;
DROP TABLE IF EXISTS geo_cache;
ALTER TABLE traffic_logs DROP COLUMN bot_score;
ALTER TABLE traffic_logs DROP COLUMN asn;
ALTER TABLE traffic_logs DROP COLUMN country;
