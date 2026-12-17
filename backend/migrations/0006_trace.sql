-- 透明网关：一条流量要能解释「入口 / 缓存 / 压缩 / 上游耗时 / 追踪号」。
ALTER TABLE traffic_logs ADD COLUMN proxy_addr TEXT NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN cache_status TEXT NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN compressed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE traffic_logs ADD COLUMN upstream_ms INTEGER;
ALTER TABLE traffic_logs ADD COLUMN trace_id TEXT NOT NULL DEFAULT '';
