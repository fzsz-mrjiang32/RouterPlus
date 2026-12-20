-- 规则条件（吸收 WAF 的第一步）：conditions 是 [{kind,value}] 的 JSON 数组，
-- 与 method/path 一起 AND 求值；WAF 的 ip/path/ua/query 语义直接复用。
ALTER TABLE rules ADD COLUMN conditions TEXT NOT NULL DEFAULT '[]';
