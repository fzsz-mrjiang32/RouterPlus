# RouterPlus 交接文档

- 交接日期：2026-12-18
- 仓库：`fzsz-mrjiang32/RouterPlus`（分支 `main`）
- 当前版本：`neo-2.0.0-a14`（`versionCode = 214`，pre-release）
- 最新提交：`c8e303b`（文件管理页面与导航）
- CI：最近一次 `main` 构建通过（`c8e303b`，run conclusion = success）
- 工作契约：`RouterPlus 工作契约 v1`（M1 真实优先 / M2 单一事实来源 / M3 可回滚优先）

---

## 1. 一句话现状

单二进制 `rp`（数据面 + 管理面 + 控制台）已完成 neo 线的 a1–a14：
重写、设置中心、流量透明化、Under Attack、nftables、编辑器/回放、规则条件（吸收 WAF）、
头像、按 IP 流量、文件管理。**Pages、GeoIP、爬虫评分尚未实现**，
设计已在 ADR 里冻结，按本文第 9 节继续。

---

## 2. 快速开始（本地）

```bash
# 依赖：Rust stable（rustup）、Node 20+、pnpm 9+
cd backend
cargo test                 # 41 单测 + 56 集成（真实服务 + 模拟上游 + 假 WS 上游）
cargo build                # debug 二进制 backend/target/debug/rp

cd ../frontend
pnpm install
pnpm test                  # Vitest：登录 / 规则 422 / 流量筛选 / 封禁 共 7 条
pnpm build                 # vue-tsc + vite → dist/

# 仓库根：六道门禁
cargo xtask check          # capabilities / model / size / waivers / debt / openapi
```

启动一个本地实例：

```bash
mkdir -p /tmp/rp-demo/data
cat > /tmp/rp-demo/rp.toml <<'EOF'
listen = "127.0.0.1:8080"
tls_listen = ""
admin_listen = "127.0.0.1:8081"
data_dir = "/tmp/rp-demo/data"
web_dir = "<repo>/frontend/dist"
admin_password = "test-pass"
traffic_sample_rate = 1.0
EOF
cd /tmp/rp-demo && <repo>/backend/target/debug/rp serve --config rp.toml
# 控制台：http://127.0.0.1:8080/_console/  账号 admin / test-pass
```

> 沙箱里的 Web 预览使用 `:3000` + `?v=<version>` 绕过旧 chunk 缓存；预览环境的反代可能吞掉
> `Set-Cookie`，此时登录令牌只放内存（见 §6）。**不要把预览口令当成生产口令。**

---

## 3. 架构地图

```
backend/                     Rust 单二进制（lib + bin `rp`）
├─ migrations/               0001…0012（含成对 .down.sql；0004 无文件是历史空号）
└─ src/
   ├─ main.rs                CLI + 三个监听器 + SIGTERM 优雅退出 + TLS 自接连接
   ├─ config.rs              rp.toml / 环境变量 / RuntimeCfg（热更新快照）
   ├─ state.rs               各表 ArcSwap 快照 + 运行状态 + client_ip / HTTPS 判定
   ├─ proxy.rs               数据面：封禁 → Under Attack → 站点 → 条件规则 → 缓存 → 回源
   ├─ rules.rs               规则编译/全序匹配/trace/条件（ip,path,ua,query）+ 保存期校验
   ├─ attack.rs              挑战页 nonce（一次性）/ 按 IP 令牌桶 / 白名单
   ├─ nft.rs                 内核封禁（feature `nft`，失败只降级）
   ├─ files.rs               托管文件路径边界（safe_rel / O_NOFOLLOW）
   ├─ crypto.rs              证书私钥 AES-256-GCM（data/keyring.key）
   ├─ store.rs               全部 SQL（显式行映射）
   ├─ admin/                 控制面：sites/rules/bans/traffic/certs/users/apikeys/files/system
   └─ tests/api.rs           56 条 e2e
frontend/src/                Vue 3 + Naive UI + UnoCSS
├─ styles/tokens.css         颜色/间距/圆角/字号/阴影唯一来源（组件不写色值）
├─ layouts/                  AppSidebar / AppTopbar / AppDock / nav.ts
├─ components/traffic/       TrafficFilterBar / RequestList / IpList / BanDialog / TrafficChart
├─ views/                    13 个页面（含 FilesView；WAF 页已删除）
└─ test/ + views/__tests__/  Vitest 测试与挂载工具
xtask/                       六道门禁的实现
capabilities.yaml            61 条能力（50 implemented / 11 retired）
```

数据面顺序（改这里前先读 `docs/architecture.md`）：

```
封禁闸门 → Under Attack → 站点匹配 → 条件规则(block/redirect/mock/proxy)
        → 响应缓存 → 回源 → 边缘压缩 → 证据/摘要（trace_id）
```

---

## 4. 数据库与迁移

- 迁移：0001 init、0002 security、0003 evidence、**0004 无文件（历史空号）**、0005 runtime_cfg、
  0006 trace 六字段、0007 under_attack 白名单、0008 replayed_from、0009 rule_trace/req_body、
  0010 users.avatar、0011 rules.conditions、0012 WAF → 规则。
- 每个 up 都有 `.down.sql`；`cargo xtask model check` 缺配对即失败。
- `migrations_are_reversible` 在内存库跑完整 up → down → 断言无残留表。
- **回滚注意**：证书私钥已加密；a13 之前版本读不了密文。回滚前要么把 `certs.key_pem` 还原成明文，
  要么重新上传证书。`data/keyring.key` 必须与 `routerplus.db` 一起备份。
- `0012_waf_into_rules`：`waf_rules` → `[WAF] ` 前缀条件规则（优先级 50，保留启停）；
  down 只删导入项。`waf_rules` 表仍在（只读历史），下个版本再删。

---

## 5. 能力与契约状态

`capabilities.yaml`：**50 implemented / 11 retired**，`cargo xtask check` 6/6。

近期关键能力：

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| `settings.runtime` | implemented | `settings_hot_reload` |
| `traffic.trace` / `rule.trace` | implemented | `traffic_trace_explains_route` / `trace_records_skipped_reason` |
| `traffic.replay` / `traffic.ips` | implemented | `replay_records_result` / `traffic_ips_summarize_clients` |
| `rule.conditions` | implemented | `rule_conditions_block` |
| `console.under_attack` | implemented | `under_attack_challenges_unknown_clients` |
| `ban.kernel.nftables` | implemented（可降级） | `ban_kernel_degrades_without_root` |
| `files.manage` | implemented | `files_crud_and_rejects_escape` |
| `profile.avatar` | implemented | `avatar_is_stored_server_side` |
| `waf.*` | **retired** | replacement = `rule.conditions` |
| `pages.runtime` / `rule.rewrite.steps` / `worker.runtime` / `cluster.sync` / `cert.acme` | retired | 见 YAML reason |

契约要点（违反即回退）：
- 新能力必须 `implemented` + `plane`（文件:符号）+ `e2e`；没有假成功；
- 领域字段只改 `schema/rp.model.yaml`，然后 `cargo xtask model gen`；
- 迁移 append-only，up/down 成对；
- 文档与代码同 PR；release note 四段。

---

## 6. 安全模型（必须知道的边界）

| 面 | 现状 |
| --- | --- |
| 会话 | HttpOnly + SameSite=Lax（HTTPS 下 Secure），库内只存 sha256；前端不写 localStorage；预览环境 cookie 被吞时令牌只放内存并带 `Authorization` |
| 代理信任 | `X-Forwarded-For` / `X-Forwarded-Proto` 只对 `trusted_proxies` 生效；TLS 标记优先 |
| 证书私钥 | AES-256-GCM，密钥 `data/keyring.key`（0600）；启动迁移历史明文；备份必须带 keyring |
| 文件 | 根 `data/files`；`..`/绝对路径/控制符拒绝；`O_NOFOLLOW`；symlink 只展示不跟随；单文件 ≤ 10 MiB |
| WAF 合并 | 旧 WAF 规则已导入为条件规则；WAF API/页面/引擎删除，避免两套模型 |
| 内核封禁 | 只同步单个公网 IPv4；无 feature/root/nft 时降级并计数，用户态始终权威 |

---

## 7. 前端设计系统与交互约定

- 颜色/间距/字号/圆角只引用 `styles/tokens.css`；`.vue` 里不写 `#hex`/`rgba`/`opacity` 压灰。
- Naive UI 只通过 `themeOverrides` 映射令牌，不逐组件重画皮肤。
- 弹窗：桌面 560px，手机 `100vw - 16px`；底部按钮在手机上纵向铺满。
- 列表：桌面自绘行/表格，手机卡片；字段带标签，操作单独一行（避免按钮被压扁）。
- 导航：侧栏 6 项 + 手机底栏同源；站点作用域顶部有「返回 + 作用域下拉」。
- 改接口后：`cargo xtask openapi gen` → `pnpm gen:api` → `pnpm build`（C5.4）。

---

## 8. 已交付的重要提交（近两轮）

| 提交 | 内容 |
| --- | --- |
| `c8e303b` | 文件管理页面与导航（a14） |
| `0a65739` | 托管文件 API + 路径安全测试（a14） |
| `d965c10` | 预览环境登录（内存令牌）、移除 WAF 前端、Files/Pages ADR（a13） |
| `42f7c76` | WAF 彻底并入规则（0012 导入） |
| `6621ba2` | 条件规则编辑器、删 WAF 页、IP 列表字段/按钮修复 |
| `c86af0c` | 规则条件模型与 trace `condition` |
| `059b59f` | a11：流量 IP 视角、头像、规则条件化 ADR |
| `c1cac77` | 流量页重做、封禁弹窗、头像上传 |

远端 15 个 issue（#2–#16）已全部修复并关闭，逐条证据见 `docs/releases/neo-2.0.0-a8.md`。

---

## 9. 未完成事项（按建议顺序）

### 9.1 Pages（`pages.runtime`）

- 设计：`docs/adr/0005-files-and-pages.md`
- 待做：`pages` 表（domain → 目录、SPA 开关）、管理 API + 页面、数据面静态处理（只 GET/HEAD，
  禁止目录列举，index/SPA 兜底）、e2e（index/404/SPA）、能力从 retired → implemented。
- 复用 `files::resolve` / `open_file` 的路径安全；TLS 复用现有 certs（按域名）。

### 9.2 GeoIP + 爬虫评分

- 设计：`docs/adr/0004-rule-conditions-geo.md`（状态：规则条件已实施，Geo/评分待实施）
- 已定策略：MMDB **随包分发**（DB-IP Lite，CC BY 4.0，附 LICENSE/NOTICE）；
  首查本地库，未命中异步联网补询并写 `geo_cache`；**unknown 放行**；地理条件走规则链；
  控制台与环回 IP 不做地理判定。
- 待做：`geoip_db` 配置 + MMDB 读取、`geo_cache` 迁移、`country/asn` 条件、bot score 计算与展示。

### 9.3 其他

- `waf_rules` 表待下个版本删除（先确认回滚窗口已过）。
- 条件规则自动导入没有去重（迁移只运行一次，手放重放才会重复）。
- 回放不支持二进制/分块请求体（会 422，明确拒绝）。
- 前端交互测试只覆盖 4 个流程（waiver 0004 已关闭，但没有覆盖率门槛）。

---

## 10. 运维与交接注意

1. **GitHub PAT 轮换**：仓库 `origin` URL 里内嵌过 PAT，交接后请在 GitHub 撤销并重新设置：
   `git remote set-url origin https://<new-token>@github.com/fzsz-mrjiang32/RouterPlus.git`
2. 沙箱/预览数据在 `/tmp`，会被清理；持久数据只在 `data/`（含 `keyring.key`）。
3. 本机 Rust 工具链若装在 `work/.toolchain`（非仓库），换环境需重新 `rustup`；CI 使用 stable。
4. 发布：`deploy.sh` / `update.sh`；`version.json` 的 `versionCode` 只增；只发布 `linux-x86_64`。
5. 每次发布前：`cargo xtask check` 6/6、`cargo test`、`pnpm test`、`pnpm build`；
   release note 四段；回滚演练记录进 release note（C9.5）。
6. 改模型：`schema/rp.model.yaml` → `cargo xtask model gen` → OpenAPI → `pnpm gen:api`；
   不要手改 `models_gen.rs` / `schema/generated/columns.json`。

---

## 11. 常用命令速查

```bash
# 六道门禁
cargo xtask check
cargo xtask model check | capabilities check | size check | waivers check | debt check | openapi check

# 生成链
cargo xtask model gen
cargo xtask openapi gen && (cd frontend && pnpm gen:api)

# 发布构建
(cd frontend && pnpm build)
(cd backend && cargo build --release)         # 需要内核封禁再加 --features nft

# 数据库回滚演练（测试环境）
#   按版本倒序执行 backend/migrations/*.down.sql，再重新 up；
#   自动化版本见 e2e migrations_are_reversible
```

---

## 12. 文档索引

- `docs/architecture.md` —— 模块、流水线、热更新
- `docs/settings.md` —— 运行期参数、Under Attack 白名单
- `docs/security.md` —— 会话、代理信任、私钥加密
- `docs/files.md` —— 托管文件根目录、上限与路径规则
- `docs/waf.md` —— WAF 已并入规则条件的映射表
- `docs/rule-semantics.md` —— 匹配顺序与动作
- `docs/release-process.md` —— 版本号、迁移 up/down 约定、release note 四段
- `docs/adr/0004-rule-conditions-geo.md` —— Geo/评分待办
- `docs/adr/0005-files-and-pages.md` —— Pages 设计
- `docs/releases/neo-2.0.0-a*.md` —— 每个版本的变更/迁移/回滚/已知问题