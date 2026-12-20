# neo-2.0.0-a13（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a13`，`versionCode = 213`
- 渠道：pre-release

## 1. 能力变化

**WAF 彻底并入规则**

- 删除 `/api/waf-rules` 路由、WAF 引擎、`WafRule` 模型与前端 API；`waf.crud` / `waf.save_validation` / `waf.site_scope` 标记为 `retired`，replacement = `rule.conditions`。
- 迁移 0012 把现有 `waf_rules` 逐条导入为带条件的 block 规则（名称前缀 `[WAF] `，优先级 50，条件 `[{kind,value}]`）；停用状态保留。`waf_rules` 表保留一个版本用于回滚，数据面不再读取。
- 回滚（down）只删除 `[WAF] ` 前缀的导入规则，不动原表。

**登录在预览/反代环境可用**

- 会话仍以 HttpOnly cookie 为主；当环境吞掉 `Set-Cookie` 时，登录返回的令牌只放**内存**并随请求携带 `Authorization`，不写 localStorage、刷新即失效。

**其他**

- 站点概览去掉 WAF 磁贴；API Key 的资源列表去掉 `waf`。
- 按 IP 列表字段标签与按钮挤压的修复保留。

## 2. 迁移步骤

自动执行 `0012_waf_into_rules`。导入后可在规则页看到 `[WAF] ...` 的条件规则，改名/改优先级即可；原 `waf_rules` 数据保留。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

回到 a12；`0012` 的导入规则会保留（a12 不读 `conditions`，但也不影响），`waf_rules` 数据未动。若要彻底恢复 WAF 行为，回滚后重新部署 a12 即可。

## 4. 已知问题

- `waf_rules` 表仍在（只读历史数据），下个版本再删。
- 导入规则没有去重：同一 WAF 规则多次执行 0012 会重复（迁移只跑一次，风险仅限手工重放）。
- 内存令牌只在当前页面生命周期内有效；刷新后若 cookie 被环境丢弃，需要重新登录。
