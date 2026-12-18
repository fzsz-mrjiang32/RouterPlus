# neo-2.0.0-a5（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a5`，`versionCode = 205`
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

**能力恢复**

- `console.under_attack` 从 `retired` 改为 `implemented`：
  - `challenge`：未通过校验的站点请求返回 `503` + 校验页；页面脚本写入一次性 `rp_challenge`（10 分钟有效）后刷新，没有 JavaScript 的客户端拿不到内容；
  - `ratelimit`：按 IP 令牌桶限速（速率可在设置页调，突发为 3 倍），超限 `429` + `Retry-After`；
  - 白名单：`ip:`（单 IP / CIDR）与 `path:`（路径前缀）永远先放行。
- 设置页新增 Under Attack 卡片（模式 / RPS / 白名单）；开启后顶部出现全站横幅，点「调整」直达设置。
- 迁移 0007：新增 `attack_whitelist` 表（kind + value + created_at，唯一约束），白名单整组替换。

**行为变更**

- 闸门位置：封禁之后、站点匹配之前——被封 IP 不会浪费挑战页，未通过校验的流量进不了规则/WAF。
- 只作用于站点流量；控制台、`/api`、健康检查不受影响。

## 2. 迁移步骤

1. 启动时自动执行 `0007_under_attack`，只新增表，不改既有数据。
2. 默认 `underAttack = off`，升级后行为与 a4 完全一致；需要时在「设置 → Under Attack」开启。
3. 若从旧版（2.0.0-b3 之前）迁移：旧开关没有对应数据，需要重新选一次模式与白名单。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 回到 a4；`attack_whitelist` 表留在库里，旧版本不读取，不影响启动。
- 回滚前建议先把 Under Attack 设为 `off`，避免新版闸门在回滚窗口内拦截正常流量。
- 数据备份：`tar` 一份 `<prefix>/data/`。

## 4. 已知问题

- 挑战 nonce 在内存里，进程重启后已签发的 cookie 失效，客户端会再看到一次校验页（预期行为）。
- 限速是单进程内存令牌桶：重启清零，多实例不共享；需要跨实例限速时应在上游负载均衡层做。
- 挑战页不依赖外部资源，但没有做 PoW；对无头浏览器只能提高成本，不能完全拦截。
- 没有 down 迁移（waiver 0001，2027-06-30 到期）：回滚靠整包。
