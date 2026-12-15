-- 规则命中轨迹：记录「地址匹配到了哪些规则」以及「每条规则是否真的执行了」。
--
-- 老实现只有 matchedRuleId，且写的是「地址匹配到的第一条规则」，
-- 于是 matchPath='*' 的 WAF 规则会在流量面板上恒显示「已匹配」，
-- 哪怕它的条件一个都没满足、一个字节都没改。
-- 新字段存 JSON 数组：[{ id, name, action, priority, status, reason }]
-- status: applied=已执行 / not_applied=匹配但未执行 / skipped=被早退动作短路
ALTER TABLE "TrafficLog" ADD COLUMN "matchedRules" TEXT;
