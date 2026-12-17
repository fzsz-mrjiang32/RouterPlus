# 把 main 的能力搬过来：分步计划（neo 线）

> 依据：契约 v1 的交付门禁（C1/C2/C3/C8）+ 你这两轮的反馈。
> 每条都写明「改哪里、能力 id 怎么变、拿什么证明」，避免又变成一次性大改。

## 先对齐三件事

1. **`retired` 不是永久判决**：a1 里把 Under Attack / 内核封禁 / 改写链 / Pages 等标成 `retired`，是因为当时没有实现。要搬 main 的特性，第一步是把对应条目从 `retired` 改成 `planned`（带 issue），实现完成后再改 `implemented` 并补 e2e——这是契约 §10 的硬要求，不能悄悄改状态。
2. **一次只动一类**：每条计划都是独立 PR（≤400 行，C9.1），彼此不交叉，便于回滚。
3. **UI 反馈先做**（不涉及数据面），因为它们每天都在折磨你；数据面特性（Under Attack、内核封禁）排在后面。

## P0：先用起来（无迁移、无新依赖风险）

| # | 事项 | 改哪里 | 完成标准（门禁） |
| --- | --- | --- | --- |
| 0.1 | API Key 权限改**勾选矩阵**（资源 × 读/写），替换下拉多选 | `frontend/src/views/ApiKeysView.vue` | 前端构建过；创建出的 scopes 与勾选一致（手测 + 保留 e2e `api_key_scopes_are_fine_grained`） |
| 0.2 | 流量行/抽屉里直接**封禁该 IP**（403 / drop 二选一，可填原因） | `TrafficView.vue` + 复用 `POST /api/bans` | 点一下能在「封禁」页看到该条；复用 `cache_and_ban_api` |
| 0.3 | 流量筛选器改成**可折叠面板**，站点作用域内保持同样筛选（当前 `/sites/:id/traffic` 已有筛选，但移动端挤成一行） | `TrafficView.vue` | 手机宽度下筛选不换行挤压；筛选条件在站点内可用 |
| 0.4 | 表格在手机变成**卡片列表**（时间/方法/状态/路径/耗时），桌面仍是表格 | 新增 `components/ResponsiveTable.vue`，流量/封禁/站点先接 | `<900px` 下无横向滚动；桌面无回归 |
| 0.5 | 产品图标/Logo 从 main 带过来（favicon + 侧栏图标） | `frontend/index.html`、`public/`、`layouts/DefaultLayout.vue` | 标签页与侧栏显示品牌图标 |
| 0.6 | 主题可改：**主色 + 圆角 + 控件尺寸**（浅/深色已有） | `stores/theme.ts` 扩展为 `primaryColor/radius/buttonSize`，`App.vue` 注入 `themeOverrides`；入口放「个人资料 → 外观」 | 改完即时生效、刷新保留（localStorage）；对比度可读 |
| 0.7 | 概览加**折线图**：CPU、内存、请求数、响应时间、拦截数、DB 忙等（全称标签） | 后端新增 `GET /api/stats/series?minutes=`（分钟桶 + 进程 CPU/内存 + SQLite busy）；前端 ECharts | 能力登记 `stats.series`（plane + e2e `stats_series_reports_buckets`）；空数据时显示「暂无数据」而不是空白图 |

> 0.7 的取数口径（避免又出现「68 列只写 14 列」）：
> - 请求数/拦截数/响应时间：`traffic_agg` + `traffic_logs` 的分钟聚合；
> - CPU / 内存：进程自身（`/proc/self/stat`、`/proc/self/status`），不引入重量级依赖；
> - DB busy：SQLite `busy_timeout` 触发的重试计数（需要先在 store 里加计数器，属于 0.7 的一部分）；
> - 标签全称：`CPU 使用率`、`内存占用`、`请求数`、`平均响应时间`、`拦截数`、`数据库忙等`。

## P1：Under Attack（真正的能力，不是开关）

- 先把 `console.under_attack` 从 `retired` 改为 `planned`（带 issue）。
- 语义（建议）：开启后，对未通过挑战的请求返回 503 + 挑战页/JS 校验，白名单（IP/路径/静态资源）直接放行；不做「静默降级」。
- 改动：`settings` 增加 `underAttack`（库内设置，热生效）；`proxy.rs` 在封禁后、站点前插入闸门；`/api/settings` 校验；前端设置页开关 + 全局横幅（让所有人知道现在处于该模式）。
- 证据：e2e `under_attack_challenges_unknown_clients` + `under_attack_exempts_whitelist`；能力改回 `implemented`，并在 release note 写「能力恢复」。

## P2：内核态封禁（nftables）

- 安全不变量按 C7.1 执行：用户态权威、仅单 IP 自动封禁、拒内网/环回、白名单优先、环回放行、内核失败降级可观测。
- 改动：新增 `backend/src/nft.rs`（feature gate `nft`，默认关闭）；`bans.rs` 写入时同步 set；失败只记录指标并继续用户态封禁（绝不因内核失败放行）。
- 证据：e2e 在无 root/无 nft 环境跳过并断言「降级 + 指标 +1」；有 root 的环境跑 `nft list set` 校验。能力 `ban.kernel.nftables` 改 `implemented`（带 `degraded` 说明：无 root 时仅用户态）。

## P3：把 main 其余特性排队（需要你点单）

按「对现网价值 / 迁移成本」排序，建议顺序：

1. **规则组 / 规则优先级拖拽**（纯 UI + 现有 `priority` 字段，无迁移）；
2. **改写步骤链**（数据面 + 规则模型扩展，`rule.rewrite.steps`，需要 ADR）；
3. **CDN 缓存规则**（站点级缓存键/边缘 TTL，迁移 `sites` 加列）；
4. **ACME 自动签发**（依赖外部网络，风险最高，最后做）；
5. Pages / Workers（如果还需要，属于独立运行时，不建议与上面混在一个版本）。

## 站点作用域与导航（已完成，需微调）

- 已完成：`/sites/:id`（id=0 为全局）下切换侧栏；规则/WAF/证书/流量/设置都在作用域内；主界面导航只剩 概览/站点/封禁/流量/账号/API Key。
- 待微调：0.2/0.3/0.4 都属于「作用域内体验」，做完再统一验收一次。

## 每一步的固定动作（不许省）

1. `capabilities.yaml`：新能力 = `planned` + issue；上线 = `implemented` + `plane` + `e2e`。
2. 新字段 → `schema/rp.model.yaml` → `cargo xtask model gen`；迁移 append-only。
3. 新接口/页面 → e2e（真进程）或明确登记为前端能力（`console:`）。
4. `cargo xtask check` 全绿 + `cargo test` + `pnpm build`，再合。
5. 版本按 minor 递增（当前 `neo-2.0.0-a2`；P1 起建议 `a3`），release note 四段齐全。
