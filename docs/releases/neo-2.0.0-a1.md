# neo-2.0.0-a1（pre-release）

- 日期：2026-12-16
- 版本：`neo-2.0.0-a1`，`versionCode = 201`（上一代 `2.0.0-b3 = 117`，可覆盖升级）
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

**新增**

- 单二进制交付：数据面、管理面（REST + OpenAPI）、控制台静态资源在同一个 `rp` 进程里；不再有 IPC、pid 编排与 `bootstrap`。
- 能力登记与门禁：`capabilities.yaml` + `cargo xtask check`（能力 ↔ 路由 ↔ e2e、模型生成物、OpenAPI、文件行数、豁免、存量债）。
- 统一错误体 `{"error":{"code","message","field?","capability?"}}`；字段值非法 422（带 `field`）、状态冲突 409、未实现 501、已下线 410。
- 规则 / WAF 保存期校验：非法动作、非 http(s) 代理目标、坏 IP/CIDR、未实现动作当场拒绝，不再「保存成功但运行期静默丢弃」。
- 部署工具：`deploy.sh`（首次安装，systemd 或 pid 文件）、`update.sh`（备份 → 替换 → 健康检查 → 失败自动回滚 → `--rollback`）。

**行为变更**

- 规则匹配顺序改为 **priority 升序 → 路径更具体优先 → id 升序**（此前是路径长度优先）。**如果某条规则靠「路径更长」压过别人，升级后命中结果会变**，请检查 priority。详见 [ADR 0002](../adr/0002-rule-order-priority-first.md) 与 [规则语义](../rule-semantics.md)。

**下线（本线不提供，`capabilities.yaml` 里为 `retired`，界面无入口）**

- 改写步骤链（`rule.rewrite.steps`）、Pages、Workers、集群 / 节点同步、nftables 内核态封禁、Under Attack、流量回放、托管文件、OTA 在线升级、GraphQL 兼容层、ACME 自动签发。

## 2. 迁移步骤

**与 `2.0.0-b3`（五进程）不兼容，不支持原地升级。**

1. 新装：解压发布包，`sudo ./deploy.sh`（默认 `/opt/routerplus`，HTTP 8080、HTTPS 8443、管理面 127.0.0.1:8081）。
2. 重建配置：站点 / 规则 / WAF / 封禁在控制台（`/_console`）里重新录入；旧 SQLite 表结构不同，不做自动迁移。
3. 证书：从旧实例导出 PEM，在「证书」页重新上传（或直接生成自签）。
4. 管理员口令：首次启动生成在 `<prefix>/data/admin-password`（0600）。
5. 旧实例保持在 `v2.0.0-b3` 标签，确认新实例稳定后再下线。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 恢复 `<prefix>/.prev` 里的二进制、`dist/` 与 `version.json`，重启并做健康检查；结果写进 `<prefix>/history.log`。
- **数据不跟着回滚**：如果新版本已经改过数据库结构，回滚前先 `tar` 一份 `<prefix>/data/`。
- 升级失败会自动走同一条恢复路径，失败产物留在 `<prefix>/.failed`。

## 4. 已知问题

- 没有优雅退出（C4.6）：SIGTERM 会硬断在途请求，写队列尾部观测可能丢。见 [waivers/0003](../waivers/0003-graceful-shutdown.md)，2027-03-31 到期。
- 没有 down 迁移（C4.1）：只能用整包回滚，数据需要自己备份。见 [waivers/0001](../waivers/0001-down-migrations.md)，2027-06-30 到期。
- 没有逐规则 trace（C3.4 / C6.2）：流量明细回答不了「为什么没命中这条规则」。见 [waivers/0002](../waivers/0002-trace.md)，2027-03-31 到期。
- 前端只有类型检查，没有四条关键交互测试（C8.4）。见 [waivers/0004](../waivers/0004-frontend-interaction-tests.md)，2027-06-30 到期。
- 只发布 `linux-x86_64`；控制面默认只绑本机（对外需要显式改 `admin_listen` 并自行加防火墙）。

## 5. 回滚演练（预发，2026-12-16）

在同一台机器上用发布包实跑，覆盖「升级 / 降级拒绝 / 手动回滚 / 失败自动回滚」：

| 步骤 | 动作 | 结果 |
| --- | --- | --- |
| 1 | `deploy.sh` 全新安装 a1 | 建库 + 生成管理员口令后即就绪，`/health` 返回 `neo-2.0.0-a1` |
| 2 | `update.sh` 升到 a2 | 1s 完成（停进程 → 换文件 → 起进程 → 健康检查），`/health` 返回 `neo-2.0.0-a2` |
| 3 | 用 a1 包尝试降级 | 拒绝：`versionCode 从 202 降到 201`，服务仍是 a2 |
| 4 | `update.sh --rollback` | 回到 a1，`/health` 校验通过 |
| 5 | 用故意起不来的 a3 包升级 | 健康检查失败 → **自动回滚到 a2**，退出码 1，`.failed/` 保留 a3 |
| 6 | 再次 `--rollback` | 回到 a2（`.prev` 只保留一步），pid 文件与实际进程一致 |

结论：升级与回滚都能在秒级完成，失败路径不会把服务留在半坏状态；数据库不含结构变更，因此本次演练没有数据恢复步骤。上线后每个版本仍需按 C9.5 做一次同样的演练。