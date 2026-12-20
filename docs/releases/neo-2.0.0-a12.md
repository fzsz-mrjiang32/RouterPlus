# neo-2.0.0-a12（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a12`，`versionCode = 212`
- 渠道：pre-release

## 1. 能力变化

**规则条件（WAF 语义并入规则）**

- `rules.conditions`（迁移 0011）：`[{kind,value}]`，kind 支持 `ip / path / ua / query`；与 method/path 一起 AND 求值，条件不满足就继续匹配下一条。
- 规则表单新增「触发条件」编辑器（可增删多条，ip 支持 CIDR）；列表新增条件列。
- 删除 WAF 页面、导航与站点概览入口：WAF 的四种匹配语义现在就是规则条件。`/api/waf-rules` 保留为兼容 API（capability `waf.crud` 仍在，但界面不再提供）；`waf.*` 的匹配语义由 `rule.conditions` 承担。
- trace 增加 `skippedReason = "condition"`：能解释「规则存在、但条件没满足」。

**界面修复**

- 按 IP 列表：手机端每个指标带「请求 / 拦截 / 出站 / Host / 最近」标签，不再只有一串数字。
- 操作按钮不再被压扁：IP 列表与筛选工具条的按钮 `flex: none`，手机端操作区单独一行、两个按钮等宽。
- 站点概览的 WAF 磁贴移除（规则磁贴已包含条件规则）。

## 2. 迁移步骤

执行 `0011_rule_conditions`：`rules` 增加 `conditions TEXT NOT NULL DEFAULT '[]'`。旧规则条件为空，行为不变。
现有 `waf_rules` 不自动删除，保留一个版本便于回滚；需要迁移的规则可在规则页按条件重建（自动导入在后续版本）。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

回到 a11；`rules.conditions` 列保留，旧版本忽略。WAF 页面在回滚后恢复，`waf_rules` 数据未动。

## 4. 已知问题

- WAF → 规则的条件**自动导入**尚未实现（本轮只做模型与界面）；`waf_rules` 仍由兼容 API 和旧数据面闸门生效。
- GeoIP、爬虫评分仍按 ADR 0004 待实施：随包分发 MMDB、unknown 放行、地理条件交给规则链。
- 条件暂不支持 `country/asn/bot_score`（等 Geo/评分落地后加入）。
