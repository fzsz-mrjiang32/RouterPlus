-- 只移除自动导入的规则（按前缀识别）；waf_rules 原始数据仍在。
DELETE FROM rules WHERE name LIKE '[WAF] %';
