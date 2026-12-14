# Under Attack 应急模式

遭遇 CC 洪泛 / 高频扫射时，在「设置 → 安全」一键开启的全局兜底防护。

## 它做什么

开启后，对**所有匿名代理请求**启用每 IP 速率限制：

- 每 IP 每 60 秒默认最多 120 次请求（可用 `RP_UNDER_ATTACK_RPM` 调整）；
- 超限请求直接返回 `429 Too Many Requests`，带 `retry-after: 60` 与 `x-rpplus-under-attack: 1`；
- 超限请求**不进入规则匹配、不落流量正文**，从源头压低数据面 CPU、内存与磁盘压力；
- **管理员白名单 IP**（WAF 受信 IP / 本机）豁免，不会被自己的限流挡住；
- 关闭后立即恢复，限流状态清空、零残留。

## 设计取舍

1. **内存态，不持久化**。开启状态只存进程内存，启动时读 `RP_UNDER_ATTACK=1` 作为初值。
   这是刻意的：应急开关应在服务重启后默认关闭，避免「忘了关」导致长期限速误伤正常流量。
   需要长期生效就写进 `.env` 的 `RP_UNDER_ATTACK=1`。
2. **全局兜底，不替代站点 WAF**。它在 WAF 之后、规则之前执行，用于攻击流量绕过/压垮站点级防护时的最后一道闸。
3. **热路径零开销**。关闭时 `isBlocked()` 第一行返回 false，不碰任何状态；开启时一次 Map 查询 + 定期 prune。
4. **有界内存**。限流桶按 IP 分桶，30 秒 prune 一次过期桶，4096 容量上限，本身不构成内存隐患。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `RP_UNDER_ATTACK` | `0` | `1` = 启动时即开启 |
| `RP_UNDER_ATTACK_RPM` | `120` | 每 IP 每 60 秒配额（1~100000） |

## 接口（GraphQL，需管理员登录）

```graphql
query { underAttack { enabled blockedTotal limitedIps rpm } }

mutation { setUnderAttack(enabled: true) { enabled blockedTotal limitedIps rpm } }
```

- `blockedTotal`：本次开启期间累计拦截请求数；
- `limitedIps`：当前窗口内被限流的 IP 数；
- `rpm`：当前配额。

管理 API v1 端点详见 `docs/api-keys.md`，交互式调试见设置 → API 密钥页。

## 验证

单元测试 `packages/server/test/under-attack.spec.ts`（6 项）覆盖：默认关闭零拦截、按 IP 配额、不同 IP 独立计数、开关清空状态、限流表有界、RPM 可配。

端到端已验证（本地隔离实例）：外部 IP 前 3 次 200、第 4 次起 429（RPM=3），不同 IP 独立计数，429 头正确，管理员本机 IP 豁免，GraphQL 热开关生效。

## 日志级别

开启/关闭各打一条 WARN/LOG 到「设置 → 日志」，便于审计何时进入应急模式。
