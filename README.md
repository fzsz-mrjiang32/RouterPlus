# RouterPlus++（neo 线）

自托管的 HTTP/HTTPS 流量入口：按 Host + 路径把请求送到上游，按规则拦截 / 跳转 / 直回 / 改写上游，带响应缓存、边缘压缩、WebSocket 透传、WAF、封禁和流量观测。**单二进制**（数据面 + 控制面 + 内置控制台），数据落在单个 SQLite 文件里，不依赖外部服务。

- 当前版本：**neo-2.0.0-a2**（pre-release；`versionCode = 202`，见 [`version.json`](version.json)）
- 定位：自有设备 / 自有账号的协议联调、故障注入与流量分析。规则只作用于你部署的这一层，到上游始终走正常 TLS 校验。
- 许可：GPL-3.0-or-later

> 版本线说明：`neo-` 是重写版的产品线前缀，语义化版本跟在后面（`neo-2.0.0-a1` ↔ Cargo 里的 `2.0.0-a1`）。`versionCode` 是单调递增的整数，部署脚本用它判断能否升级 / 是否降级。

## 能力边界

界面上的每个开关都能指向一行数据面代码和一条 e2e 断言；没有实现的能力不会出现在界面上。完整登记见 [`capabilities.yaml`](capabilities.yaml)，规则见 [`docs/capability-model.md`](docs/capability-model.md)。

| 能力 | 状态 |
| --- | --- |
| 登录 / 会话 / 改口令 / 角色（admin 可写、viewer 只读） | ✅ |
| API Key（`npk_` 前缀、只存哈希、scope、有效期） | ✅ |
| 站点 CRUD + Host 匹配（精确 / 通配 / 兜底） | ✅ |
| 规则（block / redirect / mock / proxy），priority 优先的全序匹配 | ✅ |
| 规则与 WAF 的保存期校验（非法配置 422 + 字段级错误码） | ✅ |
| WAF（ip / path / ua / query） | ✅ |
| 封禁（单 IP / CIDR、TTL、drop / 403），用户态闸门 | ✅ |
| 响应缓存（TTL、容量上限、`Vary` 变体） | ✅ |
| 流量明细 + 分钟聚合 + 概览 | ✅ |
| TLS 终止（自签 / 上传 PEM、SNI 热加载） | ✅ |
| 控制台（11 个页面，路径可热改，默认 `/_console`） | ✅ |
| WebSocket / HTTP Upgrade 透传 | ✅ |
| 边缘 gzip / brotli | ✅ |
| Prometheus 指标 `/metrics`、健康检查 `/health` | ✅ |
| 改写步骤链、Pages、Workers、集群、nftables 内核封禁、Under Attack、ACME | ⛔ 本版不提供（登记为 `retired`，界面无入口） |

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

首次启动没有管理员时：配置了 `admin_password` 就用它，否则生成随机口令写到 `data/admin-password`（0600）。控制台默认在 `/_console`，可在设置页热改。

## 部署与升级

发布包是**预编译**的：一个 `rp` 二进制 + 已构建的 `dist/` + `version.json` + 两个脚本，目标机不需要 Rust / Node。

```bash
tar -xzf routerplus-neo-2.0.0-a1-linux-x86_64.tar.gz
cd routerplus-neo-2.0.0-a1-linux-x86_64

sudo ./deploy.sh                       # 装到 /opt/routerplus，监听 8080
sudo ./deploy.sh --prefix /srv/rp --port 80
sudo ./deploy.sh --no-systemd          # 不用 systemd，用 pid 文件托管

sudo ./update.sh                       # 用新包升级（自动备份、失败自动回滚）
sudo ./update.sh --rollback            # 回到上一版本
```

脚本会维护 `<prefix>/version.json`（当前版本）、`<prefix>/history.log`（部署/升级/回滚记录）和 `<prefix>/.prev/`（回滚点）。细节与参数见 [`docs/deployment.md`](docs/deployment.md)。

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
- [docs/plan.md](docs/plan.md) —— 分阶段路线图（设置中心 / 模型透明化 / Under Attack / 内核封禁 / 编辑器与重放）
- [docs/main-port-plan.md](docs/main-port-plan.md) —— 从 main 逐步搬特性的计划（UI → Under Attack → 内核封禁 → 编辑器/回放）
- [docs/adr/](docs/adr/) —— 架构决策记录；[docs/waivers/](docs/waivers/) —— 明确记录的欠债与到期时间