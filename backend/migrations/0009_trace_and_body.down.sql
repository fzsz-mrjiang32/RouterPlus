-- 0009 的回滚：匹配链与请求体都属于证据层，直接删列。
ALTER TABLE traffic_detail DROP COLUMN req_body_captured;
ALTER TABLE traffic_detail DROP COLUMN req_body;
ALTER TABLE traffic_detail DROP COLUMN rule_trace;
