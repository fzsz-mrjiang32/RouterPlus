# RouterPlus++（neo 线）

> 自托管的 HTTP/HTTPS 流量入口
> 
## 目录

```
backend/          Rust 单二进制（lib + bin `rp`）：数据面 + 管理面 + 静态资源
frontend/         Vue 3 + Vite + TS + Pinia + Naive UI（构建产物 dist/ 由后端托管）
schema/           rp.model.yaml：领域字段唯一来源（生成 models_gen.rs 与列清单）
xtask/            工程门禁：capabilities / model / size / waivers / debt / openapi
capabilities.yaml 能力登记表（界面 ↔ 接口 ↔ e2e）
deploy.sh         首次部署（用本目录里预编译好的 rp + dist）
update.sh         升级 / 回滚（带 .prev 回滚点与健康检查）
docs/             架构、能力模型、规则语义、ADR、豁免、部署与发布
```

## 本地开发

```bash
# 后端（默认读 rp.toml；示例见 backend/rp.example.toml）
cd backend && cargo run -- serve --config rp.toml

# 前端
cd frontend && pnpm install && pnpm dev    # 5173，/api 代理到 127.0.0.1:8080

# 改了后端接口后重新生成前端类型
cd backend && cargo run -- openapi > ../frontend/openapi.json
cd frontend && pnpm gen:api
```

首次启动：配置 `admin_password` 或使用 `data/admin-password`生成的随机密码。
控制台默认在 `/_console`，可在设置页更改以避免未授权的访问。

## 部署与升级

发布包是预编译的 `rp` 二进制和前端dist

```bash
tar -xzf routerplus-neo-2.0.0-a1-linux-x86_64.tar.gz
cd routerplus-neo-2.0.0-a1-linux-x86_64

sudo ./deploy.sh                       # 装到 /opt/routerplus，监听 8080
sudo ./deploy.sh --prefix /srv/rp --port 80
sudo ./deploy.sh --no-systemd          # 不用 systemd，用 pid 文件托管

sudo ./update.sh                       # 用新包升级（自动备份、失败自动回滚）
sudo ./update.sh --rollback            # 回到上一版本
```

脚本会维护 `<prefix>/version.json`（当前版本）、`<prefix>/history.log`（部署/升级/回滚记录）和 `<prefix>/.prev/`（回滚点）。
细节与参数见 [`docs/deployment.md`](docs/deployment.md)。

## 工程门禁

```bash
cargo xtask check      # 能力登记 / 模型生成物 / 行数 / 豁免 / 存量债 / OpenAPI，一次跑完
```

| 命令 | 检查什么 | 失败意味着 |
| --- | --- | --- |
| `cargo xtask capabilities check` | `capabilities.yaml` ↔ 路由表 ↔ 前端路由 ↔ e2e 函数名 | 界面有、登记无 / 假成功 / 断言找不到 |
| `cargo xtask model check` | `schema/rp.model.yaml` → 生成物 ↔ 迁移列 | 手改生成物、字段重复定义、迁移与模型不一致 |
| `cargo xtask openapi check` | 后端 OpenAPI ↔ `frontend/openapi.json` | 改了接口没重新导出，前端类型会漂 |
| `cargo xtask size check` | 前端单文件 ≤ 600 行 | 该文件只许拆分 |
| `cargo xtask waivers check` | `docs/waivers/*.md` 是否到期 | 欠债过期没还 |
| `cargo xtask debt check` | 存量债只减不增 | 往老坑里加东西 |

CI 见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)。

## 文档

- [docs/architecture.md](docs/architecture.md) —— 单二进制 / 快照热更新 / 数据面流水线等设计取舍
- [docs/rule-semantics.md](docs/rule-semantics.md) —— 匹配顺序、四种动作、保存期校验（行为变更以此为准）
- [docs/capability-model.md](docs/capability-model.md) —— 四种能力状态，以及怎么新增 / 下线一个能力
- [docs/deployment.md](docs/deployment.md) —— 部署、升级、回滚、systemd 与目录约定
- [docs/release-process.md](docs/release-process.md) —— 版本号、预发布、release note 四段式
- [docs/main-port-plan.md](docs/main-port-plan.md) —— 从 main 逐步搬特性的计划（UI → Under Attack → 内核封禁 → 编辑器/回放）
- [docs/adr/](docs/adr/) —— 架构决策记录；[docs/waivers/](docs/waivers/) —— 明确记录的欠债与到期时间
