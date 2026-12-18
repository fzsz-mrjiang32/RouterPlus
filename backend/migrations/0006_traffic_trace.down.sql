-- 0006 的回滚：先删索引，再删列（SQLite 不允许删带索引的列）。
DROP INDEX IF EXISTS idx_traffic_trace;
ALTER TABLE traffic_logs DROP COLUMN trace_id;
ALTER TABLE traffic_logs DROP COLUMN upstream_ms;
ALTER TABLE traffic_logs DROP COLUMN compressed;
ALTER TABLE traffic_logs DROP COLUMN cache_status;
ALTER TABLE traffic_logs DROP COLUMN tls_version;
ALTER TABLE traffic_logs DROP COLUMN proxy_addr;
