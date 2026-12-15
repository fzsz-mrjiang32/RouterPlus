# archive/ — 已退役实现（只读参考）

本目录保存被 Rust 五进程架构取代的旧实现，**不参与构建、不参与启动、不再接受功能修改**。

| 目录 | 原位置 | 说明 |
|---|---|---|
| `server/` | `packages/server` | 旧 NestJS 单进程后端（代理 + 控制台 API + Prisma + Worker/插件/集群等） |
| `engine/` | `packages/engine` | 旧「Rust 预览数据面」`rpplus-engine`，已被 `rust/crates/rp-engine` 完整取代 |
| `scripts/start-nest.sh` | `scripts/start.sh` | 旧 NestJS 单进程启动脚本（已由 Rust `rp-bootstrap` 启动脚本取代） |
| `scripts/start-engine.sh` | `scripts/start-engine.sh` | 旧预览引擎启动脚本 |
| `scripts/bench-rule-match.mjs` 等 | `scripts/` | 依赖 `packages/server/dist` 的规则对齐/国家表生成脚本 |

## 现行架构

- 启动入口：`scripts/start.sh` → `rust/target/release/rp-bootstrap run`
- 进程：`rp-bootstrap` 编排 `rp-sqlite` / `rp-engine` / `rp-panel` / `rp-static`
- 对外入口：只有 `rp-engine`（HTTP/HTTPS）。控制台与静态资源由引擎按 `CONSOLE_PATH`（默认 `/_console`）反代到仅监听本机的 `rp-panel` / `rp-static`
- 旧 Prisma 数据库：`rp-sqlite` 启动时按 `sqlite.legacy_db_path` 自动导入（`scripts/start.sh` 会从 `.env`/旧路径解析）

需要查阅旧实现语义时读这里；新功能一律写在 `rust/` 与 `packages/web/`。
