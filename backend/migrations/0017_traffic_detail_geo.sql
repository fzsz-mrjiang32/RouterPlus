-- 证据层补地理与评分分项（#19 / #21）：
-- geo 是 JSON：{country, asn, asnOrg, unknown, botScore, botComponents:[{label,score}]}
-- unknown 显式落盘，规则 trace 里也记「unknown 放行」，不再靠「没有字段」表达。
ALTER TABLE traffic_detail ADD COLUMN geo TEXT NOT NULL DEFAULT '{}';
