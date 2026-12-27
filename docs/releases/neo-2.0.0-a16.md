# neo-2.0.0-a16 发布说明

- 版本：`neo-2.0.0-a16`（versionCode 216，pre-release）
- 日期：2026-12-27
- 相对 a15 的提交：`b9b9be4`（#19）、`3180da6`（#17）、本版（#18 / 部署 / 加固 / 图标）

## 1. 能力变化

| 能力 | 变化 | 说明 |
| --- | --- | --- |
| `cert.acme` | **retired → implemented** | Let's Encrypt ACME v2 自动签发（HTTP-01，ADR 0007）。`POST /_console/api/certs/acme` 后台签发，`GET /_console/api/certs/acme` 查状态；成功落 `certs` 表并热重载 TLS。`directoryUrl` 可指向 staging / 本地服务器。到期自动续期留待后续（状态已带 expires_at） |
| `rule.rewrite.steps` | **retired → implemented** | 改写步骤链（ADR 0006，#17）：req.header set/remove、req.path replacePrefix、resp.header set/remove、resp.status set；只对 proxy 生效；保存期校验（逐跳头/自管头拒绝）；trace 逐步可解释；规则编辑器带有序步骤行 |
| `bot.score` | 增强（#19） | 七档评分（空 UA/扫描器/无头/客户端/爬虫/浏览器/未识别）进 runtime 设置，保存即生效；同一规则对同一请求可翻转判定 |
| 管理面暴露 | **收紧（安全默认）** | `admin_listen` **默认关闭**且只允许绑环回（配置了公网地址拒绝启动）；管理面只走控制台前缀，探活走 `<console>/health` |
| 部署 | 变更 | `deploy.sh` + `update.sh` 合并为 **`rpctl.sh`**（TUI 菜单，自动判断新装/升级/回滚）；专用 `rpplus` 系统用户（nologin）运行；systemd 单元加固（NoNewPrivileges / ProtectSystem=strict / ReadWritePaths 仅数据目录）+ `AmbientCapabilities=CAP_NET_BIND_SERVICE CAP_NET_ADMIN`（特权端口 + nftables 内核封禁，不用 root） |
| DDoS 演练 | 新增 | `rp-storm` 压测工具（并发连接洪泛 + RPS/状态码/延迟分位报告），上线前自测 Under Attack 是否生效 |
| 产品图标 | 变更 | 全新 anime 风格图标（favicon / apple-touch-icon / 侧栏 / 登录页） |

无下线能力；`capabilities.yaml` 共 66 条（58 implemented / 8 retired）。

## 2. 迁移步骤

- 数据库：迁移 0001–0019（新增 `0019_rule_rewrite`：`rules.rewrite TEXT DEFAULT '[]'`，带 down，`migrations_are_reversible` 覆盖全量 up→down→up）。
- 配置：`admin_listen` 不写即关闭；如果原来配了 `127.0.0.1:8081` 会继续生效（仅环回）；配了非环回地址将**拒绝启动**——管理面请走控制台前缀。
- 部署脚本：`deploy.sh` / `update.sh` 已移除，用 `rpctl.sh`（参数向后兼容 `--prefix/--port/--no-systemd` 等）。
- 需要人工做的：升级后外部探活/监控改指 `<console>/health`（此前 #22 已要求）；部署命令从 `deploy.sh`/`update.sh` 换成 `rpctl.sh`。

## 3. 回滚命令

```bash
sudo ./rpctl.sh rollback     # 回到上一次升级前的 rp / dist / version.json
```

数据无需恢复（回滚不碰数据目录）。若需跨版本回滚到 0019 之前的库结构：

```bash
sqlite3 data/routerplus.db < backend/migrations/0019_rule_rewrite.down.sql   # 单条
# 或整链演练：e2e migrations_are_reversible 已覆盖全量 up→down→up
```

注意：回滚前确认 `data/keyring.key` 与 `routerplus.db` 一起备份（私钥加密依赖 keyring）。

## 4. 已知问题

- ACME 只做按需签发，**没有到期自动续期**（状态接口已带 expires_at，续期只是定时器包一层，下一版补）。
- ACME 只支持 HTTP-01：通配符域名（需 DNS-01）与 TLS-ALPN 刻意不做（ADR 0007）。
- `resp.body` / `req.query` 改写刻意不做（ADR 0006「刻意不做」清单）。
- 前端交互测试无覆盖率门槛（waiver 0004 已关闭，维持）。
- 反向 DNS 刻意不做：没有可靠数据源，不制造假信号（#19 备注）。
- 本轮沙箱演练限制：release 回滚演练以 e2e `migrations_are_reversible` + 假 ACME 服务器全链路代替真实环境演练；rpctl.sh 在目标机首次运行请先 `status` 再 `install`。
