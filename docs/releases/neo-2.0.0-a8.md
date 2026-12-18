# neo-2.0.0-a8（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a8`，`versionCode = 208`
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

本轮集中关闭远端 15 个 issue，全部带测试：

| issue | 结果 |
| --- | --- |
| #2 迁移回滚 | 每个迁移都有 `NNNN_name.down.sql`；`xtask model check` 缺一即红；e2e `migrations_are_reversible` 全量 up→down；waiver 0001 关闭 |
| #3 前端交互测试 | Vitest + `@vue/test-utils`：登录成功/失败、规则 422、流量筛选、封禁/解封；CI 增加 `pnpm test`；waiver 0004 关闭 |
| #4 mock Content-Type | 按响应体返回 JSON / HTML / XML / 纯文本；e2e 覆盖四种 |
| #5 SIGTERM 优雅退出 | 停止 accept → 等在途 → 排空写队列；e2e `sigterm_drains`；能力 `lifecycle.shutdown`；waiver 0003 关闭 |
| #6 X-Forwarded-Proto | 只对 `trusted_proxies` 生效；会话与挑战 cookie 同一套判断；e2e 覆盖可信/不可信 |
| #7 登录限速清理 | 后台每 10 分钟 `prune()`，单测覆盖高基数用户名与锁定条目 |
| #8 规则匹配链 | `RuleSet::trace` + 证据层 `rule_trace` + 详情页「匹配链」；e2e `trace_records_skipped_reason`；能力 `rule.trace`；waiver 0002 关闭 |
| #9 回放请求体 | 采集文本请求体；POST/PUT/PATCH 原样重放；未采集返回 422；e2e 两条 |
| #10 会话令牌 | 删除 localStorage / Bearer 注入，只走 HttpOnly cookie；e2e 校验 cookie 属性 |
| #11 私钥静态加密 | AES-256-GCM + `data/keyring.key`；启动迁移历史明文；e2e 断言库内密文、API 不回传 |
| #12 挑战 nonce | 校验即消费，10 分钟过期；单测覆盖二次使用与过期 |
| #13 Accept-Encoding | 按 q 值与通配符协商；单测覆盖 q 排序 / `*` / `q=0` |
| #14 预压缩缓存 | 带 `Content-Encoding` 的上游响应不进共享缓存；e2e 断言 `x-cache` 不命中 |
| #15 队列丢弃 | 统一 `emit()`，满/关闭计 `rp_traffic_dropped_total`；单测覆盖满队列与关闭通道 |
| #16 令牌桶膨胀 | 机会式淘汰 + 后台 10 分钟清理；单测覆盖空闲淘汰与活跃保留 |

新增能力：`rule.trace`、`lifecycle.shutdown`、`security.keys_at_rest`。

## 2. 迁移步骤

1. 自动执行 `0009_trace_and_body`（证据层加匹配链与请求体列）。
2. 首次启动生成 `data/keyring.key`，并把历史明文私钥就地加密；**升级前先备份 `data/` 整个目录**。
3. 迁移目录新增 down 文件；回滚时按倒序执行（工具见 `docs/release-process.md`）。
4. 浏览器端不再需要清 localStorage，但升级后建议强制刷新一次，避免旧 chunk 继续用 Bearer。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 二进制与 `dist/` 回到 a7；`0009` 新增的列保留，旧版本忽略。
- 若已经加密私钥，a7 读不到私钥（它只会当普通字符串交给 rustls，证书不可用）——**回滚前把 `certs` 表私钥恢复为明文或重新上传证书**；这是本轮唯一需要人工处理的数据变更。
- 数据备份：`tar` 一份 `<prefix>/data/`（含 `keyring.key`）。

## 4. 已知问题

- keyring 与数据库同机：能同时读 `data/` 的攻击者仍可解密（挡拖库，不挡 root）。
- 回放只支持文本请求体；二进制 / chunked / 超长请求明确 422。
- 匹配链只保留前 50 步；规则更多时后续步骤不写入证据层。
- 前端测试只覆盖四个关键流程，不做快照/覆盖率门槛。
- 只发布 `linux-x86_64`；控制面默认只绑本机。
