# 「使用预览版引擎」开关（v2.0.0-a1，已废弃）

> **已废弃**：v2.0.0-b3 起后端整体为 Rust 五进程，不再有「预览引擎」开关与回退路径，本文仅作历史记录。

## 开关位置

设置 → **网络与 HTTPS** → 第一组「使用预览版引擎」。

## 行为

| 操作 | 效果 |
|---|---|
| 打开 | 管理后端启动 Rust engine 子进程，把当前规则与默认上游热下发到控制面，代理流量切到 engine 数据面 |
| 关闭 | 停止 engine 进程，流量回退到 NestJS 稳定内核 |
| engine 不可用 / 转发失败 | **自动降级**回 NestJS 内核（响应头 `x-data-plane: engine` 标记走引擎的流量） |
| 规则变更后 | **自动下发**（规则写操作后 300ms 去抖推送；设置页「同步规则」仍保留为手动兜底） |

状态卡片展示：进程是否运行、健康状态、版本/versionCode、已同步规则数、数据面地址、最近错误、统计快照
（请求数 / 已转发 / 已拦截 / P95 延迟 / 流量）。

## 功能边界（务必知悉）

预览引擎只实现 **pass / mock / deny / drop** 四种规则动作。以下能力**暂不生效**：

- 站点路由（多 Host / 多端口按站点转发）
- WAF、IP 封禁、设备封禁
- 鉴权模块（boeyu 等）
- 请求/响应改写、缓存
- 流量落库与统计页

因此生产环境请**保持关闭**；该开关仅用于灰度验证引擎行为。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `USE_PREVIEW_ENGINE` | 首次建库的初值（之后以库为准，页面可热切换） | `0` |
| `ENGINE_BIN` | engine 二进制路径 | 自动探测 `packages/engine/target/{release,debug}/rpplus-engine` |
| `ENGINE_LISTEN` | 数据面监听 | `127.0.0.1:18080` |
| `ENGINE_CONTROL` | 控制面监听 | `127.0.0.1:19090` |

## 改动文件

- engine：`Cargo.toml` / `src/proxy.rs`（rustls HTTPS 上游 + 上游热更新）、`src/ipc.rs`（`/upstream` 接口 + health 携带规则数/上游）
- 后端：`src/engine/`（EngineService 进程管理/规则同步、engine-forward 切流转发、路径解析）、`app.module.ts`、`graphql/{types,config.resolver}.ts`（`engineStatus` / `setPreviewEngine` / `syncEngineRules`）、`proxy/proxy.middleware.ts`（切流入口 + 降级）、`config/*`、`prisma/schema.prisma` + 迁移
- 前端：`views/SettingsView.vue`、`types.ts`、`i18n/{zh,en}.ts`
- 文档：`README.md`、`.env.example`、`schema.gql`（自动生成）

## 验证结果

- `pnpm test:engine`：15 项通过（含 HTTPS 上游转发、规则动作、上游下发）
- `pnpm test`：1112 项通过
- `pnpm build` / `pnpm build:engine` / `pnpm release:ota`：通过
- 端到端：开→关→切流→降级全链路实测通过
  - 开：engine 启动、版本 `2.0.0-a1`、同步 5 条规则、上游正确下发
  - 切流：代理响应头 `x-data-plane: engine`，内容来自 engine 转发的 HTTPS 上游
  - 降级：关闭后响应头 `x-proxy-mode: stream`（NestJS 内核）
