-- 条件规则自动导入去重。
-- 0012 把 waf_rules 导入成带 '[WAF] ' 前缀的条件规则；迁移本身只跑一次，但手工重放
-- （或从旧库拷贝后重放）会产生完全相同的重复行。这里只处理带该前缀的导入项
-- （0012.down 也按同一前缀删除），按 (name, site_id, conditions) 保留 id 最小的一条。
-- 用户自己写的规则不会被碰：前缀是导入项的专属标记。
DELETE FROM rules
WHERE name LIKE '[WAF] %'
  AND id NOT IN (
    SELECT MIN(id) FROM rules
    WHERE name LIKE '[WAF] %'
    GROUP BY name, site_id, conditions
  );
