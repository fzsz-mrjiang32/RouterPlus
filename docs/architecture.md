# 架构：单二进制 + 类型化前端

`backend/` + `frontend/` 是 neo 线的唯一实现：单二进制、清晰模块、REST/OpenAPI + 类型化前端。旧五进程实现（`rust/` + `packages/web`）已从本分支移除，需要考古时看 `v2.0.0-b3` 那个提交。

## 目录

```
backend/                      Rust 单二进制（lib + bin `rp`）
├─ migrations/                 SQLite schema（sqlx 迁移，编译期嵌入）
├─ src/
│  ├─ main.rs                  CLI：serve / migrate / openapi / hash-password
│  ├─ config.rs                rp.toml + 环境变量 + RuntimeCfg（运行期参数快照）
│  ├─ db.rs                    连接池 + 迁移 + 初始管理员
│  ├─ models.rs                API 数据结构（手写部分：输入体）
│  ├─ models_gen.rs            @generated：Site / Rule / TrafficLog（勿手改）
│  ├─ store.rs                 全部 SQL（显式行映射，无 ORM/无宏）
│  ├─ rules.rs                 规则编译 + 匹配（ArcSwap 快照）+ 保存期校验
│  ├─ files.rs                 托管文件：路径边界 / 上传下载 / symlink 防护
│  ├─ crypto.rs                证书私钥静态加密（keyring）
│  ├─ bans.rs                  封禁表（CIDR + 过期 + 最具体优先）
│  ├─ attack.rs               Under Attack：挑战页 nonce、按 IP 令牌桶、白名单
│  ├─ nft.rs                  内核态封禁（feature nft）：单公网 IP 同步 set，失败只降级
│  ├─ cache.rs                 响应缓存（有界、TTL、Vary 变体）
│  ├─ auth.rs                  Argon2 口令 + 会话（令牌只存 sha256）
│  ├─ ratelimit.rs             登录失败限速（IP + 账号，指数退避锁定）
│  ├─ upgrade.rs               HTTP Upgrade 透传（WebSocket 隧道）
│  ├─ compress.rs              边缘 gzip / brotli 协商压缩
│  ├─ metrics.rs               Prometheus 计数器
│  ├─ traffic.rs               流量事件 → 批量落库（聚合 + 采样明细）
│  ├─ proxy.rs                 数据面：封禁 → 攻击闸门 → 站点 → 条件规则 → 缓存 → 回源
│  ├─ tls.rs                   证书解析 / 自签 / SNI 解析器（热加载）
│  ├─ state.rs                 运行状态（配置、运行期参数、各表快照、缓存、HTTP 客户端）
│  ├─ admin/                   控制面：axum 路由 + 每个资源一个文件 + OpenAPI
│  └─ error.rs                 统一错误 → {"error": {"code","message","field?","capability?"}}
└─ tests/api.rs                起真实服务 + 模拟上游的集成测试

frontend/                      Vue 3 + Vite + TS + Pinia + Naive UI + UnoCSS
├─ openapi.json                后端 `rp openapi` 导出
└─ src/
   ├─ api/schema.d.ts          openapi-typescript 生成的类型（勿手改）
   ├─ api/client.ts            openapi-fetch 客户端（自动带 token、401 跳登录）
   ├─ api/index.ts             按资源的类型化调用
   ├─ stores/auth.ts           Pinia 登录态
   ├─ router/                  路由 + 登录守卫
   ├─ layouts/                 侧栏布局
   ├─ views/                   每个页面一个文件（都在 600 行内）
   ├─ styles/tokens.css        设计令牌：颜色 / 间距 / 圆角 / 字号 / 阴影的唯一来源
   ├─ styles/base.css          基础层：页面骨架、工具类、Naive UI 对齐
   └─ utils/format.ts          字节 / 时间 / 状态码格式化

schema/rp.model.yaml           领域模型唯一来源（xtask 生成 models_gen.rs）
xtask/                         工程门禁：capabilities / model / size check
capabilities.yaml              能力登记表（界面 ↔ 接口 ↔ e2e）
```

## 设计取舍

- **单二进制**：一个 `rp` 进程同时跑数据面、管理面、静态资源；`admin_listen` 再开一个只含管理面的本机端口。不再有进程间 JSON-RPC、pid 编排和 `bootstrap`。
- **内核封禁只做加速，不做判定**：`--features nft` 时把单个公网 IPv4 同步进 nftables set；没有 feature / 没有 root / 命令失败都只是降级 + 指标，用户态 `BanTable` 始终是权威，不会因为内核失败放行。
- **回放复用真实链路**：按原方法 / 路径 / 请求头发一次到当前站点上游，结果作为 `replayedFrom` 的新流量落库；证据层已打码的凭据不会被重放。
- **攻击模式是闸门不是开关**：`under_attack` 在封禁之后、站点之前生效；挑战 nonce 由本进程签发并限时，限速是每 IP 令牌桶，白名单（IP/路径）永远先放行——没有「写库但不生效」的中间态。
- **一条流量能自证**：摘要同时写入入口地址、TLS 版本、缓存状态、压缩算法、回源耗时与追踪号（`x-trace-id` 同源），不靠事后推断——缓存命中与压缩都是数据面当时的事实。
- **热更新靠快照**：站点 / 规则 / 封禁 / 证书 / 文件配置都是「读库 → 编译 → `ArcSwap` 整体替换」，读路径无锁；写入接口保存后立刻 reload，证书由 SNI 解析器每次握手取最新快照，不需要重启监听。
- **运行期参数也是快照**：采集上限、缓存容量、环回放行、登录限速放在 `ArcSwap<RuntimeCfg>` 里，`runtime_cfg` 表按字段存（带 `updated_at`）；设置页保存后整块替换，同时把容量推给缓存、把阈值推给登录限速器。`rp.toml` 只作为首次启动默认值，库里的值优先——不会出现「文件里改了、面板改了，实际用的还是第三个数」。
- **SQL 显式写**：不用 ORM、不用编译期检查宏（`query!` 需要连库），迁移文件是唯一 schema 来源；查询集中在 `store.rs`，改表只动两处。
- **模型单一来源**：`schema/rp.model.yaml` 定义字段，`cargo xtask model gen` 生成 `backend/src/models_gen.rs` 与建表列清单；TS 类型经 OpenAPI 生成，不手写第二份。
- **类型贯通**：后端 `utoipa` 生成 OpenAPI，`rp openapi` 导出，前端 `pnpm gen:api` 生成 `schema.d.ts`；接口改字段后前端编译期就能发现。
- **数据面流水线**：封禁闸门 → Under Attack → 站点匹配 → 条件规则（block/redirect/mock/proxy）→ 响应缓存 → 回源；每步都是独立函数，流量事件通过 channel 批量落库，不在请求路径上写 SQLite。
- **回源头处理**：`Connection` 点名的头按逐跳头剥掉；对端不在 `trusted_proxies` 时 `X-Forwarded-For` 一律由引擎覆盖成真实对端 IP，在可信反代之后则按链从右往左取第一个不可信地址作为客户端 IP；`X-Forwarded-Host` / `X-Forwarded-Proto` 一并补上。
- **WebSocket 透传**：升级请求照样过封禁 / 站点 / 规则条件，命中后与上游做 101 握手并双向对拷字节；`http` 与 `https` 上游都支持，首帧随 101 一起到达的情况也做了补发。
- **边缘压缩**：按 `Accept-Encoding` 协商 br / gzip，只压完整可缓冲、未压缩的文本类响应；缓存里存原文、出站再压，因此同一份缓存能服务不同编码的客户端。
- **样式只有一层令牌**：颜色 / 间距 / 字号 / 圆角全部来自 `styles/tokens.css`，组件与页面只引用语义变量，不写色值；用户改主色时只覆盖 `--brand`，hover / 按下 / 浅底色由 `color-mix` 自动派生，Naive UI 的色值在运行时从计算样式读回，避免 JS 与 CSS 各存一份。
- **鉴权分两层**：控制台账号有 `admin` / `viewer` 两种角色（viewer 只读）；外部系统用 `npk_` 前缀的 API Key，库里只存 sha256，`admin` scope 可写、`read` scope 只读，支持有效期。会话令牌同样只存哈希。

## 运行

```bash
# 后端（默认读 rp.toml）
cd backend
cargo run --release -- serve --config rp.toml
# 或只导出 OpenAPI / 跑迁移
cargo run -- openapi > ../frontend/openapi.json
cargo run -- migrate --config rp.toml

# 前端
cd frontend
pnpm install
pnpm gen:api     # 后端接口变了之后重新生成类型
pnpm dev         # 5173，/api 代理到 127.0.0.1:8080
pnpm build       # 输出 dist/，由后端在 /_console 下托管
```

首次启动没有管理员时：有 `admin_password` 用它，没有就生成随机口令写到 `data/admin-password`（0600）。

## 控制台路径（内置兜底站点）

面板不是普通站点：它是全局内置的「系统控制台」，固定排在站点列表首位、标记「系统 / 只读 · 不可删除」，不写 `sites` 表，删除接口对 id=0 返回 400。

- 默认路径 `/_console`，由 `rp.toml` 的 `console_path` 或设置页的「控制台路径」决定；**库里的值优先**，所以改一次就持久生效，不必重启。
- 页面、静态资源以及面板自身的 `/api`、`/auth`、`/health` 接口**全部**挂在该前缀下；旧路径在保存后立即失效（回落数据面，无站点则 404）。前端从当前 URL 推导 API 前缀，因此改路径后会自动跳转到新地址。
- 根路径 `/` 只有在**没有站点命中该 Host** 时才 302/303 跳到当前前缀；命中站点时照常回源，站点首页不会被面板接管。对外只暴露引擎端口，管理面 `admin_listen` 是另一套纯 API 端口。
- 校验：必须以 `/` 开头、不能是 `/`、不能抢占 `api/auth/health/graphql/system` 等内置首段，禁止路径穿越。

## 测试

```bash
cargo xtask check                 # 能力登记 / 模型生成物 / 行数 / 豁免 / 存量债 / OpenAPI（仓库根目录）
cd backend && cargo test          # 41 项单测 + 56 项集成测试（真实服务 + 模拟上游 + 假 WS 上游）
cd frontend && pnpm build         # vue-tsc 类型检查 + 构建
```

## 工程门禁（契约 v1）

| 命令 | 检查什么 | 失败意味着 |
| --- | --- | --- |
| `cargo xtask capabilities check` | `capabilities.yaml` ↔ 路由表 ↔ 前端路由 ↔ e2e 函数名 | 界面有、登记无 / 假成功 / 断言找不到 |
| `cargo xtask model check` | `schema/rp.model.yaml` → 生成物 ↔ 迁移列 | 手改了生成物、字段重复定义、迁移与模型不一致 |
| `cargo xtask size check` | 前端单文件 ≤ 600 行 | 该文件只许拆分 |
| `cargo xtask waivers check` | `docs/waivers/*.md` 的到期时间 | 欠债过期没还 |
| `cargo xtask debt check` | 存量债只减不增（旧实现已移除，基线归零） | 新代码往老坑里加东西 |
| `cargo xtask openapi check` | 后端 OpenAPI ↔ `frontend/openapi.json` | 改了接口没重新导出，前端类型会漂 |

CI 配置见 `.github/workflows/ci.yml`（六道闸 + 上述检查）。能力怎么登记见 [docs/capability-model.md](capability-model.md)，规则语义见 [docs/rule-semantics.md](rule-semantics.md)。

## 当前能力（第一版核心闭环）

| 能力 | 状态 |
| --- | --- |
| 登录 / 会话 / 改口令 | ✅ Argon2 + HttpOnly cookie（HTTPS 下带 Secure）+ Bearer；令牌只存 sha256 |
| 站点 CRUD + Host 匹配（精确 / 通配 / 兜底） | ✅ |
| 规则（block / redirect / mock / proxy） | ✅ 前缀 + 方法 + 站点范围 + 优先级 + 触发条件（ip/path/ua/query） |
| WAF | ⛔ 已并入规则条件（API/页面/引擎删除，能力登记 retired） |
| 封禁（单 IP / CIDR、ttl、status403 / drop、命中计数） | ✅ 用户态权威；nftables 内核态可选（失败降级） |
| 响应缓存（匿名 GET、TTL、容量上限、`Vary` 变体、`Vary: *` 不缓存） | ✅ 站点级 |
| 流量明细 + 分钟聚合 + 概览 | ✅ 采样落库、按条件筛选 |
| TLS 终止（自签 / 上传 PEM、SNI 热加载） | ✅ |
| 控制台前端 | ✅ 概览 / 站点 / 规则 / 封禁 / 流量 / 证书 / 账号 / API Key / 文件 / 设置 |
| 控制台路径热改 | ✅ 页面与接口整体挂在可配置前缀下（默认 `/_console`），设置页改完立即生效并自动跳转；内置「系统控制台」站点只读、不可删除 |
| WebSocket / HTTP Upgrade 透传 | ✅ 过完整控制面后与上游 101 握手并双向对拷 |
| 边缘压缩（br / gzip） | ✅ 按 `Accept-Encoding` 协商，缓存存原文、出站再压 |
| 多用户 + 角色 | ✅ admin 可写 / viewer 只读，至少保留一个管理员 |
| API Key | ✅ `npk_` 前缀、库里只存哈希、`admin`/`read` scope、有效期、最近使用时间 |
| 登录限速 | ✅ IP + 账号双维度，指数退避锁定，429 + `Retry-After` |
| 可信反代 / 真实客户端 IP | ✅ `trusted_proxies` 网段内的 `X-Forwarded-For` 才采信 |
| Prometheus 指标 | ✅ `GET /metrics`（需鉴权；仅管理端口与 `/_console/metrics`） |
| 改写步骤链 / Pages / Workers / 集群 | ⛔ 本版不提供（`capabilities.yaml` 里为 `retired`，界面无入口） |
