-- WAF 并入规则：把现有 WAF 规则转成带条件的 block 规则。
-- 保留 waf_rules 表一个版本用于回滚（数据面已不再读取它）。
INSERT INTO rules(site_id, name, enabled, priority, match_method, match_path, action, target, status, created_at, updated_at, conditions)
SELECT site_id,
       '[WAF] ' || name,
       enabled,
       50,
       '*',
       '',
       'block',
       '',
       403,
       created_at,
       created_at,
       json_array(json_object('kind', kind, 'value', pattern))
FROM waf_rules
WHERE action = 'block';
