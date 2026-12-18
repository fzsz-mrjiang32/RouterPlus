# neo-2.0.0-a6（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a6`，`versionCode = 206`
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

**能力恢复**

- `ban.kernel.nftables`（implemented，编译期 feature `nft`）：把单个公网 IPv4 的封禁同步进 nftables set。没有 feature / 没有 root / `nft` 命令失败时**只降级**并累加 `rp_nft_degraded_total`，用户态闸门照常拦截；环回、私网、CIDR、IPv6 不进内核。
- `traffic.replay`（implemented）：`POST /api/traffic/{id}/replay` 按原方法 / 路径 / 请求头再发一次到当前站点上游，结果落成一条新流量（`replayedFrom`），控制台详情页可直接点「按原请求再发一次」。

**新增**

- `rule.order`：规则列表支持拖拽排序，按提交顺序重写 `priority`（10、20、30…），一个事务内完成，任一 id 不存在整体回滚。
- `rule.mock_editor`：mock 响应体改用 CodeMirror 6（JSON / XML / HTML），保存期前后端都校验 JSON；纯文本 / HTML 不受影响。
- 迁移 0008：`traffic_logs.replayed_from`（NULL = 原始请求）。

**行为变更**

- 规则列表多了一列拖拽手柄；排序会直接改 priority，和手填优先级等价。
- 回放不携带请求体（当前也不采集请求体），且不会复用 cookie / Authorization（证据层已打码）。

## 2. 迁移步骤

1. 启动时自动执行 `0008_traffic_replay`，只加一列 + 索引。
2. 内核封禁默认**不启用**：需要 `cargo build --release --features nft`，并以 root 运行、目标机有 `nft`；否则自动降级，无需配置。
3. 回放不需要额外配置；如果原 Host 的站点已删除，接口返回 404 并说明原因。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 回到 a5；`replayed_from` 列留在库里，旧版本忽略即可。
- 若用了 `--features nft`，回滚后内核 set 不再维护，建议 `nft flush set inet rp banned`（或删表 `nft delete table inet rp`）。
- 数据备份：`tar` 一份 `<prefix>/data/`。

## 4. 已知问题

- 内核 set 只覆盖单个公网 IPv4：CIDR 与 IPv6 仍由用户态逐请求判定。
- 内核 set 是「重建式」同步（flush + add）：同步瞬间内核层为空，但用户态仍在拦截，不会放行。
- 回放不带请求体；对依赖 POST body 的接口，重放只能验证路由与响应头。
- 拖拽排序只调整当前作用域内的顺序；跨站点拖动不在本轮范围。
- 没有 down 迁移（waiver 0001，2027-06-30 到期）：回滚靠整包。
