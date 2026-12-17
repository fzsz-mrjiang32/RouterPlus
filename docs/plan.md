# 路线图（neo 线）· 一步一步交付

> 原则：每一步都是一个可验收的闭环——迁移 + 能力登记 + e2e + 文档 + 门控全绿，才勾掉。
> 不做「一次全量」：那会同时引入迁移、数据面、UI 三类风险，回滚时无法定位。

## 已完成（基线）

| # | 内容 | 证据 |
| --- | --- | --- |
| ✅ | 单二进制 + 6 道门禁 + 能力登记 + deploy/update + a1 pre-release | `capabilities.yaml`、CI、release |
| ✅ | 站点作用域（site 0 = 全局）、主导航收敛、旧路径重定向 | `/sites/:id/*`、router 重定向 |
| ✅ | 流量证据层（头/体/耗时）、WS 实时会话、车票卡片、客户端/Host/上游三段、上游状态码、规则名 | 迁移 0003/0004、`traffic_detail` |
| ✅ | 权限勾选矩阵（资源 × 读写）、个人资料、主题（主色/圆角/按钮尺寸，双写服务端） | `settings.ui`、`ApiKeysView` |
| ✅ | 概览折线图 + 时间区间（默认 24h）、手机卡片、筛选弹窗、排版清理 | `/api/stats/series`、`ResponsiveTable` |

## P1 设置中心（去硬编码）· 3 个提交

| 步 | 做什么 | 交付物 | 门控/证据 |
| --- | --- | --- | --- |
| 1.1 | 运行期配置快照：`capture_max_bytes`、`cache_max_entries`、`cache_max_body_bytes`、`ban_allow_loopback`、`login_*` 从 `rp.toml` 迁到设置表，`ArcSwap` 热生效 | 迁移 0005、`RuntimeCfg` | e2e `settings_hot_reload` |
| 1.2 | 设置页分组（常规/观测/安全/账户/关于），字段说明只留一行 | `SettingsView.vue` | 手机不换行、无描述长句 |
| 1.3 | 能力登记 + README/设置文档 | `capabilities.yaml`、`docs/` | xtask 6/6 |

**DoD**：改任一设置 → 立即生效 → 重启保留；非法值 422 + 字段。

## P2 数据模型透明化（网关内涵）· 2–3 个提交

| 步 | 做什么 | 交付物 | 门控/证据 |
| --- | --- | --- | --- |
| 2.1 | 摘要补字段：`proxy_addr`（入口地址）、`tls_version`、`cache_status`(hit/miss/bypass)、`compressed`、`upstream_ms`、`trace_id` | 迁移 0006 + 模型 | `model check` 列一致 |
| 2.2 | 车票卡片与详情展示这些字段（不写描述性文案，只放值/图标） | `TrafficView` | 手机卡片仍紧凑 |
| 2.3 | 回答「为什么」：每条流量能解释 谁进来→经过谁→去哪→怎么回 | e2e `traffic_trace_explains_route` | 断言 trace 六字段 |

## P3 Under Attack（双模式）· 3 个提交

| 步 | 做什么 | 交付物 | 门控/证据 |
| --- | --- | --- | --- |
| 3.1 | 设置：`under_attack = off/challenge/ratelimit` + 白名单 + 全局横幅 | 迁移 0007、设置页 | 状态可回滚 |
| 3.2 | 数据面闸门（封禁后、站点前）；challenge 返回 503 + 校验页；ratelimit 走令牌桶 | `proxy.rs`、`ratelimit.rs` | 两条 e2e |
| 3.3 | 能力从 `retired` → `implemented`，release note 写「能力恢复」 | `capabilities.yaml` | `under_attack_*` e2e |

## P4 内核态封禁（nftables）· 2 个提交

| 步 | 做什么 | 交付物 | 门控/证据 |
| --- | --- | --- | --- |
| 4.1 | `nft` feature gate：单 IP 自动封禁同步 set；失败只降级 + 指标，绝不放行 | `nft.rs`、`bans.rs` | C7.1 六条不变量 |
| 4.2 | 降级 e2e（无 root 跳过并断言降级）+ root 环境 `nft list set` | e2e | 能力 `ban.kernel.nftables` |

## P5 编辑器与重放 · 3 个提交

| 步 | 做什么 | 交付物 | 门控/证据 |
| --- | --- | --- | --- |
| 5.1 | CodeMirror 6 组件（JSON / XML / HTML），移动端软键盘与选择可用（Monaco 不做，官方不支持触屏） | `components/CodeEditor.vue` | 手机可编辑保存 |
| 5.2 | mock 响应体 / 规则 target 用编辑器；格式校验在保存期 422 | 规则表单 | e2e `mock_body_rejects_invalid_json` |
| 5.3 | 重放：`POST /api/traffic/{id}/replay`（同请求再发一次，记录结果与来源） | 详情页按钮 | e2e `replay_records_result` |

## P6 main 其余特性（需你点单，按价值排序）

1. 规则组 / 拖拽排序（无迁移，先做）
2. 改写步骤链（ADR + 规则模型扩展）
3. CDN 缓存规则（`sites` 加列）
4. ACME 自动签发（外部网络依赖）
5. Pages / Workers（独立运行时，单独评估）

## 每一步的固定门控

1. 迁移 append-only，up + down（waiver 0001 到期前补齐）；
2. `schema/rp.model.yaml` 改字段 → `cargo xtask model gen`；
3. 新能力：`planned` → `implemented`，必须有 `plane` + e2e；
4. `cargo xtask check` 6/6、`cargo test`、`pnpm build`；
5. README/相关 docs 同 PR 更新；
6. release note 四段（能力变化/迁移/回滚/已知问题）。
