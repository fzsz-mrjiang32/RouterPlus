# neo-2.0.0-a3（pre-release）

- 日期：2026-12-17
- 版本：`neo-2.0.0-a3`，`versionCode = 203`
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

**新增**

- 控制台视觉重做：统一设计令牌（`frontend/src/styles/tokens.css`）、lucide 图标、236px 侧栏 + 手机底部导航、概览 KPI 磁贴与渐变曲线、登录页品牌化。功能与路由不变，主题（浅/深/跟随系统）与自定义主色继续可用。
- `settings.runtime`（implemented）：采集上限、缓存容量、响应体上限、环回放行、登录限速从 `rp.toml` 迁到库里，设置页保存后**立即生效**，重启从 `runtime_cfg` 读回。字段范围与 422 语义见 [docs/settings.md](../settings.md)。
- 设置页按 常规 / 观测 / 安全 / 账户 / 关于 分组，每组一个保存按钮；手机宽度下标签与控件不折行。
- 非法的运行期参数返回 `422` 并带字段名（如 `runtime.loginLockMaxSecs`）；先整体校验、再落库、最后换快照，不会「一半生效」。

**行为变更**

- `rp.toml` / 环境变量里的 `capture_max_bytes`、`cache_max_entries`、`cache_max_body_bytes`、`ban_allow_loopback`、`login_*` 改为**首次启动的默认值**。一旦在控制台保存过，库里的值优先；之后改文件不会覆盖已保存的设置。
- `GET /api/settings` 多返回一个 `runtime` 对象；`PUT /api/settings` 接受 `runtime` 部分更新（只写传入的键）。

**修复**

- `cargo xtask model check` 现在能识别 `ALTER TABLE ... ADD COLUMN`，与 `schema/rp.model.yaml` 对齐（此前 0003 追加的列会让门禁一直红着）。

**未变化**

- 其余能力状态与 a2 一致：Under Attack、nftables 内核封禁、改写链、Pages / Workers、ACME 仍为 `retired`，界面无入口。

## 2. 迁移步骤

1. 自动迁移：启动时执行 `0005_runtime_cfg`，新建 `runtime_cfg` 表；不改动既有表。
2. 配置：原来写在 `rp.toml` 的采集/缓存/封禁/登录参数会作为初始值继续生效，无需手工搬运；如需调整，在控制台「设置」页改并保存。
3. 升级后建议核对一次：`GET /api/settings` 的 `runtime` 是否与预期一致（尤其是关过环回放行的严格环境）。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 二进制与 `dist/` 回到 a2；`runtime_cfg` 表会留在库里，旧版本不读它，**不影响启动**，重新升到 a3 后设置仍在。
- 其余数据无需恢复；如不放心，回滚前 `tar` 一份 `<prefix>/data/`。

## 4. 已知问题

- 没有 down 迁移（waiver 0001，2027-06-30 到期）：回滚靠整包，表结构不回退。
- 缓存内容与登录失败计数只在内存，重启清零；容量上限与阈值保留。
- 运行期参数按字段落库，但设置页按组保存：同一组里改了多个字段仍是一次请求，不存在只保存一半的情况。
- 只发布 `linux-x86_64`；控制面默认只绑本机。