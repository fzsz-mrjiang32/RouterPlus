-- WAF 已彻底并入规则条件（0012），数据面、API 与界面都不再读 waf_rules；
-- 回滚窗口已确认，删除这张只读历史表，避免两套模型长期并存。
DROP TABLE IF EXISTS waf_rules;
