# WAF 已并入规则条件

WAF 不再是独立能力：`/api/waf-rules`、WAF 页面和数据面闸门都已删除，
`capabilities.yaml` 里的 `waf.*` 标记为 `retired`，replacement = `rule.conditions`。

## 语义映射

| 旧 WAF 类型 | 规则条件 |
| --- | --- |
| `ip`（单 IP / CIDR） | `{kind:"ip", value:"203.0.113.9"}` |
| `path`（区分大小写子串） | `{kind:"path", value:"/.env"}` |
| `ua`（忽略大小写） | `{kind:"ua", value:"sqlmap"}` |
| `query`（忽略大小写） | `{kind:"query", value:"union select"}` |

一条规则可以有多个条件，彼此是 **AND**；与 `matchMethod` / `matchPath` 一起求值。
动作固定为规则自身的 `action`（通常 `block`，状态码 403）。

## 迁移

迁移 `0012_waf_into_rules` 会把现有 `waf_rules` 逐条导入为 `[WAF] ` 前缀的 block 规则
（优先级 50，保留启停状态）。`waf_rules` 表保留一个版本用于回滚，数据面不再读取。

## 为什么没有「只记录不拦截」

数据面没有独立的告警通道；加一个只写日志的 action 会变成「看起来配了、其实没拦」（M1）。
需要观察时先看流量页/匹配链，再决定条件。
