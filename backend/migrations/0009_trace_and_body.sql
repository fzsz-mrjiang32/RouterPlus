-- 观测增强（#8 匹配链 / #9 回放请求体）：
-- rule_trace 记录每个被评估规则的命中/跳过原因；req_body 保存可回放的文本请求体。
ALTER TABLE traffic_detail ADD COLUMN rule_trace TEXT NOT NULL DEFAULT '[]';
ALTER TABLE traffic_detail ADD COLUMN req_body   TEXT NOT NULL DEFAULT '';
ALTER TABLE traffic_detail ADD COLUMN req_body_captured INTEGER NOT NULL DEFAULT 0;
