# next/ — 从零重写的新后端与新前端

旧实现（`rust/` 五进程 + `packages/web`）保留在仓库里作行为参考；这里是按「单二进制 + 清晰模块 + REST/OpenAPI + 类型化前端」重写的版本，跑通核心闭环后再替换主干。

## 目录

```
next/
├─ backend/                  Rust 单二进制（lib + bin `rp`）
│  ├─ migrations/            SQLite schema（sqlx 迁移，编译期嵌入）
│  ├─ src/
│  │  ├─ main.rs             CLI：serve / migrate / openapi / hash-password
│  │  ├─ config.rs           rp.toml + 环境变量
│  │  ├─ db.rs               连接池 + 迁移 + 初始管理员
│  │  ├─ models.rs           API 数据结构（serde + utoipa）
│  │  ├─ store.rs            全部 SQL（显式行映射，无 ORM/无宏）
│  │  ├─ rules.rs            规则编译 + 匹配（ArcSwap 快照）
│  │  ├─ waf.rs              WAF 规则编译 + 匹配
│  │  ├─ bans.rs             封禁表（CIDR + 过期 + 最具体优先）
│  │  ├─ cache.rs            响应缓存（有界、TTL）
│  │  ├─ auth.rs             Argon2 口令 + 会话
│  │  ├─ traffic.rs          流量事件 → 批量落库（聚合 + 采样明细）
│  │  ├─ proxy.rs            数据面：封禁 → 站点 → 规则 → WAF → 缓存 → 回源
│  │  ├─ tls.rs              证书解析 / 自签 / SNI 解析器（热加载）
│  │  ├─ state.rs            运行状态（配置、快照、缓存、HTTP 客户端）
│  │  ├─ admin/              控制面：axum 路由 + 每个资源一个文件 + OpenAPI
│  │  └─ error.rs            统一错误 → {"error": "..."}
│  └─ tests/api.rs           起真实服务 + 模拟上游的集成测试
└─ frontend/                 Vue 3 + Vite + TS + Pinia + Naive UI + UnoCSS
   ├─ openapi.json           后端 `rp openapi` 导出
   └─ src/
      ├─ api/schema.d.ts     openapi-typescript 生成的类型（勿手改）
      ├─ api/client.ts       openapi-fetch 客户端（自动带 token、401 跳登录）
      ├─ api/index.ts        按资源的类型化调用
      ├─ stores/auth.ts      Pinia 登录态
      ├─ router/             路由 + 登录守卫
      ├─ layouts/            侧栏布局
      ├─ views/              每个页面一个文件（都在 250 行内）
      └─ utils/format.ts     字节 / 时间 / 状态码格式化
```

## 设计取舍

- **单二进制**：一个 `rp` 进程同时跑数据面、管理面、静态资源；`admin_listen` 再开一个只含管理面的本机端口。不再有进程间 JSON-RPC、pid 编排和 `bootstrap`。
- **热更新靠快照**：站点 / 规则 / WAF / 封禁 / 证书都是「读库 → 编译 → `ArcSwap` 整体替换」，读路径无锁；写入接口保存后立刻 reload，证书由 SNI 解析器每次握手取最新快照，不需要重启监听。
- **SQL 显式写**：不用 ORM、不用编译期检查宏（`query!` 需要连库），迁移文件是唯一 schema 来源；查询集中在 `store.rs`，改表只动两处。
- **类型贯通**：后端 `utoipa` 生成 OpenAPI，`rp openapi` 导出，前端 `pnpm gen:api` 生成 `schema.d.ts`；接口改字段后前端编译期就能发现。
- **数据面流水线**：封禁闸门 → 站点匹配 → 规则（block/redirect/mock/proxy）→ WAF → 响应缓存 → 回源；每步都是独立函数，流量事件通过 channel 批量落库，不在请求路径上写 SQLite。

## 运行

```bash
# 后端（默认读 rp.toml）
cd next/backend
cargo run --release -- serve --config rp.toml
# 或只导出 OpenAPI / 跑迁移
cargo run -- openapi > ../frontend/openapi.json
cargo run -- migrate --config rp.toml

# 前端
cd next/frontend
pnpm install
pnpm gen:api     # 后端接口变了之后重新生成类型
pnpm dev         # 5173，/api 代理到 127.0.0.1:8080
pnpm build       # 输出 dist/，由后端在 /_console 下托管
```

首次启动没有管理员时：有 `admin_password` 用它，没有就生成随机口令写到 `data/admin-password`（0600）。

## 测试

```bash
cd next/backend && cargo test          # 12 项单测 + 3 项集成测试（真实服务 + 模拟上游）
cd next/frontend && pnpm build         # vue-tsc 类型检查 + 构建
```

## 当前能力（第一版核心闭环）

| 能力 | 状态 |
| --- | --- |
| 登录 / 会话 / 改口令 | ✅ Argon2 + HttpOnly cookie + Bearer |
| 站点 CRUD + Host 匹配（精确 / 通配 / 兜底） | ✅ |
| 规则（block / redirect / mock / proxy） | ✅ 前缀 + 方法 + 站点范围 + 优先级 |
| WAF（ip / path / ua / query） | ✅ |
| 封禁（单 IP / CIDR、ttl、status403 / drop、命中计数） | ✅ 用户态闸门；内核 nftables 未接 |
| 响应缓存（匿名 GET、TTL、容量上限） | ✅ 站点级 |
| 流量明细 + 分钟聚合 + 概览 | ✅ 采样落库、按条件筛选 |
| TLS 终止（自签 / 上传 PEM、SNI 热加载） | ✅ |
| 控制台前端（8 个页面） | ✅ 概览 / 站点 / 规则 / WAF / 封禁 / 流量 / 证书 / 设置 |
| 改写步骤链 / Pages / Workers / WebSocket / 集群 / 多用户 / API Key | ⏳ 未开始，按需逐项补 |
