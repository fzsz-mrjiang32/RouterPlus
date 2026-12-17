-- 透明网关需要知道「这条请求发到哪个上游、上游怎么答的、命中了哪条规则」。
-- 都是摘要字段（证据层仍放 traffic_detail）。
ALTER TABLE traffic_logs ADD COLUMN upstream_addr TEXT NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN upstream_status INTEGER;
ALTER TABLE traffic_logs ADD COLUMN rule_name TEXT NOT NULL DEFAULT '';
