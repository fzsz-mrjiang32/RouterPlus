# 引擎档位与能力对照（历史资料）

> **本文描述的是 Nest 时代的「预览引擎 + 档位回退」机制，已随 Nest 归档而失效。**
> v2.0.0-b3 起只有一套 Rust 数据面（`rust/crates/rp-engine`），不再有档位切换与回退；当前能力见 [rust-rewrite.md](rust-rewrite.md) 第 7 节。
> 下文保留作设计记录。

本文是引擎能力的**真相源**。前端「设置 → 网络 → 各引擎能力对照」表格、README 架构章节都应与本文一致。

数据源头是 `packages/server/src/engine/engine-tiers.ts` 里每个档位的 `capabilities`（应该提供什么）与 `implemented`（数据面现在真的能执行什么）。两者不一致时，管理后端 `EngineService.computeDataPlaneBlockers()` 会让命中相关配置的流量**整体回退**到 NestJS 稳定内核，而不是静默不执行——功能不缺失，只是没走 Rust 数据面。

## 产品定位下的引擎角色

RP++ 是**自托管的流量代理与改写网关**，数据面默认由 NestJS 稳定内核承担。Rust engine 是可选的**预览数据面**：独立进程、tokio 多线程，能力尚未齐平。生产请默认使用 `nest` 档位；切到 Rust 三档仅用于预览与性能对比。

nest 数据面进程化（与管理后端解耦）目前**尚未完成**：`RP_ENGINE_MODE=proxy` 提供了独立数据面路径，但站点路由 / WAF / 鉴权 / 改写 / 流量落库仍由管理后端进程执行。详见 [data-plane-migration.md](data-plane-migration.md)。

## 能力矩阵（以「已实现」为准）

| 能力 | rust-lite | rust-balanced | rust-full | nest |
|---|---|---|---|---|
| 规则动作 pass / deny / drop / mock / redirect | ✅ | ✅ | ✅ | ✅ |
| 站点路由（Host + 路径 → 上游） | 回退 | ✅ | ✅ | ✅ |
| WAF 访问控制（IP 封禁 / 白名单 / CIDR） | 回退 | ✅ | ✅ | ✅ |
| 请求头改写（FULL / JSON_PATH / REGEX / remove） | 回退 | ✅ | ✅ | ✅ |
| 改写步骤 rewriteSteps（setHeader / removeHeader / jsonPath / regex / setVar / delay） | 回退 | ✅ | ✅ | ✅ |
| 请求体整体替换 rewriteReqBody | 回退 | ✅ | ✅ | ✅ |
| 响应头改写 | 回退 | ✅ | ✅ | ✅ |
| 响应体 jsonPath 改写（op=jsonPath，缓冲 body + 模板解析 + 重算长度） | 回退 | ✅ | ✅ | ✅ |
| 改写步骤中的脚本步 op=script | 回退 | 回退 | 回退 | ✅ |
| Workers 脚本 / Pages 静态站点回源 | 回退 | 回退 | 回退 | ✅ |
| Passthrough / 条件 DSL 完整语义 | 回退 | 回退 | 回退 | ✅ |
| 流量落库 / 细粒度统计 | 回退 | ✅ | ✅ | ✅ |
| CDN 缓存规则（v2.0.0-a14） | 回退 | 回退 | 回退 | 回退 |
| 集群 slave 角色（v2.0.0-a14） | 回退 | 回退 | 回退 | 回退 |

> v2.0.0-a14 补齐数据面守卫：存在启用的 CDN 缓存规则、或当前节点为集群 slave 时，`computeDataPlaneBlockers()` 会把它们计入阻塞项、整体回退 NestJS 内核——因为引擎数据面路径会绕过 NestJS 的缓存逻辑与集群快照规则，若强行接管会导致这些配置静默不生效。

**回退** = 当前配置里存在该项数据时，`shouldHandle()` 直接返回 false，这些请求由 NestJS 稳定内核处理。这是刻意的保守设计：宁可慢一点，也不能"标称支持、实际不执行"。

## Workers / Pages 与 full 档位

`rust-full` 的 `capabilities.worker = true` 表示"Full 档位规划包含 Worker"，但 `implemented.worker = false` 表示"Rust 数据面现在还不能执行 Worker 脚本"。因此：

- 即使选择 `rust-full`，命中 Worker 或 Pages 的请求也会回退到 NestJS 稳定内核。
- 界面上 Workers（`Views/WorkersView.vue`）与 Pages（`Components/PagesPanel.vue`）均标注**实验性**徽标，提示其数据面能力边界。
- 不要在 README/文档里宣称"Full 档位支持 Workers"——这与实际行为不符。

## Nest 与 Rust 的行为对照

两套数据面对规则动作采用不同命名，但语义已对齐。映射由 `packages/server/src/engine/rule-map.ts` 完成：

| 控制台动作（Nest） | Rust 内部动作 | 语义 |
|---|---|---|
| `block` | `deny` | 返回 403 |
| `drop` | `drop` | 断连，不响应 |
| `mock` | `mock` | 直接回包（status + body） |
| `redirect` | `redirect` | 301/302/307/308 跳转 |
| `rewrite` / `passthrough` / `allow` | `pass` + 改写字段 | 动作本身是放行，改写由请求/响应改写字段承载 |

- **动作优先级**一致：`drop > redirect > deny > mock`（由 engine 侧 Picker 与 NestJS 处理链共同保证）。
- **redirect 目标**校验一致：只接受 http(s)、同 origin 或白名单（`sanitizeRedirectTarget`，engine 侧对齐实现见 `proxy.rs`）。
- **头/体处理**、**变量模板**、**延时预算**等改写语义以 `common/rewrite/phases.ts` 与 engine 的 `rewrite.rs` 对照为准；已对齐的项见上表，未对齐项回退。

> 命名口径：README 与控制台面向用户使用 `mock/rewrite/block/redirect/drop/passthrough`；引擎档位表与 rule-map 内部使用 `pass/deny/drop/mock/redirect`（Rust `RuleAction` 枚举名）。本文保留两套写法并给出映射，避免误解为行为差异。

## 切换与安全

- 「使用预览版引擎」开关（设置 → 网络）：打开后管理后端拉起 engine 子进程、下发规则与默认上游，把流量切到数据面；关闭或 engine 不可用时自动降级回 NestJS。
- 响应头 `x-data-plane: engine` 标记实际走引擎的流量，便于排障。
- `ENGINE_BIN`、`ENGINE_LISTEN`、`ENGINE_CONTROL` 可指定二进制与监听地址；`USE_PREVIEW_ENGINE=1` 可作首次建库初值。
