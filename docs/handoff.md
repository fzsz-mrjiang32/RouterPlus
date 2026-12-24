# RouterPlus 交接文档

- 交接日期：2026-12-24
- 仓库：`fzsz-mrjiang32/RouterPlus`（分支 `main`）
- 当前版本：`neo-2.0.0-a15`（`versionCode = 215`，pre-release）
- 最新代码提交：`cac069f`（管理面完全收进控制台前缀，#22 严格版）；
  本交接文档自身可能再领先一个提交，以 `git log -1` 为准
- CI：最近一次 `main` 构建通过（`cac069f`，backend + frontend 两个 job 均 success）
- 工作契约：`RouterPlus 工作契约 v1`（M1 真实优先 / M2 单一事实来源 / M3 可回滚优先）
- **先读这两节**：§6「管理面暴露范围」是本轮新加的硬约束；§10 有沙箱 / 凭据 / 破坏性变更的交接注意

---

## 1. 一句话现状

单二进制 `rp`（数据面 + 管理面 + 控制台）已完成 neo 线的 a1–a15：
重写、设置中心、流量透明化、Under Attack、nftables、编辑器/回放、规则条件（吸收 WAF）、
头像、按 IP 流量、文件管理，**外加 a15 的 Pages、GeoIP（MMDB 随包 + 热重载）、爬虫评分**。
控制台真人走查发现的 #22–#27 已全部修复并关闭；**对外端口的管理面已完全收进控制台前缀**
（根路径 `/api/*`、`/health`、`/metrics` 一律归数据面）。
仍未做：#17 改写步骤链、#18 ACME（都是 `retired` 功能，要做先写 ADR）、
#19 剩下的「评分阈值可配置」（反向 DNS 刻意不做，没有可靠数据源）。

---

## 2. 快速开始（本地）

```bash
# 依赖：Rust stable（rustup）、Node 20+、pnpm 9+
cd backend
cargo test                 # 57 单测 + 71 e2e（真实服务 + 模拟上游 + 假 WS 上游）
cargo build                # debug 二进制 backend/target/debug/rp

cd ../frontend
pnpm install
pnpm test                  # Vitest：8 个文件 / 28 条（登录 / 规则 / 站点作用域 / Pages / 流量筛选 / 封禁）
pnpm build                 # vue-tsc + vite → dist/

# 仓库根：六道门禁
cargo xtask check          # capabilities / model / size / waivers / debt / openapi
```

> 沙箱里跑构建的坑（详见 §10）：Rust 工具链和 `/tmp` 会被清空、workspace inode 紧张——
> 用 `CARGO_TARGET_DIR=/home/user/rp-target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0`，
> 前端 `pnpm install --store-dir /tmp/pnpm-store`（必要时把 `frontend/` 拷到 `/tmp` 再跑）。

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
# 管理面另在本地端口：http://127.0.0.1:8081/api/... 、/health 、/metrics
# ⚠️ 对外端口（8080）根路径的 /api/*、/health、/metrics 已归数据面，探活请打 8081 或 /_console/health
```

> 沙箱里的 Web 预览使用 `:3000` + `?v=<version>` 绕过旧 chunk 缓存；预览环境的反代可能吞掉
> `Set-Cookie`，此时登录令牌只放内存（见 §6）。**不要把预览口令当成生产口令。**

---

## 3. 架构地图

```
backend/                     Rust 单二进制（lib + bin `rp`）
├─ migrations/               0001…0018（含成对 .down.sql；0004 无文件是历史空号）
└─ src/
   ├─ main.rs                CLI + 三个监听器 + SIGTERM 优雅退出 + TLS 自接连接 + writer 池接线
   ├─ config.rs              rp.toml / 环境变量 / RuntimeCfg（热更新快照）
   ├─ state.rs               各表 ArcSwap 快照 + 运行状态 + client_ip / HTTPS 判定 + geo(ArcSwap)
   ├─ db.rs                  控制面池（acquire_timeout 3s）+ 数据面专用 writer 池
   ├─ proxy.rs               数据面：封禁 → Under Attack → 站点 → 条件规则 → Pages → 缓存 → 回源
   ├─ rules.rs               规则编译/全序匹配/trace（durationNs + note）/条件 + 保存期校验
   ├─ geo.rs                 MMDB 随包读取 / geo_cache / 异步补询 / 热重载 / unknown 放行
   ├─ bot.rs                 爬虫评分（score_with_components → 分项证据）
   ├─ pages.rs               Pages 静态托管（站点作用域 + ready 判定）
   ├─ traffic.rs             证据层写入（含 traffic_detail.geo）
   ├─ upgrade.rs             WebSocket / Upgrade 隧道
   ├─ attack.rs              挑战页 nonce（一次性）/ 按 IP 令牌桶 / 白名单
   ├─ nft.rs                 内核封禁（feature `nft`，失败只降级）
   ├─ files.rs               托管文件路径边界（safe_rel / O_NOFOLLOW）
   ├─ crypto.rs              证书私钥 AES-256-GCM（data/keyring.key）
   ├─ store.rs               全部 SQL（显式行映射）
   ├─ admin/                 控制面：sites/rules/bans/traffic/certs/users/apikeys/files/pages/system
   │                         + openapi.rs（文档）+ auth.rs（login/logout/me/**session 探测**）
   └─ tests/api.rs           71 条 e2e（**管理面调用全部走 `/_console/api/...`**，见 §6）
frontend/src/                Vue 3 + Naive UI + UnoCSS
├─ styles/tokens.css         颜色/间距/圆角/字号/阴影唯一来源（组件不写色值）
├─ layouts/                  AppSidebar / AppTopbar / AppDock / nav.ts
├─ components/traffic/       TrafficFilterBar / RequestList / IpList / BanDialog
├─ views/                    14 个页面（含 FilesView / PagesView；WAF 页已删除）
└─ test/ + views/__tests__/  Vitest 测试与挂载工具（8 个 spec / 28 条）
xtask/                       六道门禁的实现
capabilities.yaml            66 条能力（56 implemented / 10 retired）
```

数据面顺序（改这里前先读 `docs/architecture.md`）：

```
封禁闸门 → Under Attack → 站点 / Page 匹配 → 条件规则(block/redirect/mock/proxy；含 geo.country/asn、bot_score)
        → Pages 静态托管（站点作用域 + 全局规则）→ 响应缓存 → 回源 → 边缘压缩 → 证据/摘要（trace_id）
```

> 顺序以 `backend/src/proxy.rs` 为准：规则在 `pages::serve` **之前**（规则可以先拦掉 Page 请求），
> Page 命中就不回源。地理/评分条件与 Pages 站点作用域都是 a15 加的。

---

## 4. 数据库与迁移

- 迁移：0001 init、0002 security、0003 evidence、**0004 无文件（历史空号）**、0005 runtime_cfg、
  0006 trace 六字段、0007 under_attack 白名单、0008 replayed_from、0009 rule_trace/req_body、
  0010 users.avatar、0011 rules.conditions、0012 WAF → 规则、**0013 pages**（domain → dir + spa）、
  **0014 geo_and_bot**（traffic_logs.country/asn/bot_score + geo_cache）、**0015 waf_import_dedupe**、
  **0016 drop_waf_rules**、**0017 traffic_detail.geo**（证据层地理/评分分项）、
  **0018 pages.site_id**（NULL = 全局；站点删除级联）。
- 每个 up 都有 `.down.sql`；`cargo xtask model check` 缺配对即失败。
- `migrations_are_reversible` 在内存库跑完整 up → down → 断言无残留表。
- **回滚注意**：证书私钥已加密；a13 之前版本读不了密文。回滚前要么把 `certs.key_pem` 还原成明文，
  要么重新上传证书。`data/keyring.key` 必须与 `routerplus.db` 一起备份。
- WAF 三步曲：`0012` 导入成 `[WAF] ` 前缀条件规则（优先级 50，保留启停）→ `0015` 按
  (name, site_id, conditions) 去重（只碰带前缀的导入项）→ `0016` **已 drop `waf_rules` 表**
  （e2e `waf_rules_table_is_dropped_and_restorable` 覆盖）。回滚到 0015 之前需要旧表数据的话，
  得从备份恢复——`waf_rules` 已经不在库里了。
- a15 新增字段的读法：`traffic_detail.geo` 是 JSON（country/asn/asnOrg/unknown/botScore/botComponents）；
  `pages.site_id` 为空表示该 Page 对所有站点生效，规则按「该站点 + 全局」评估。

---

## 5. 能力与契约状态

`capabilities.yaml`：**56 implemented / 10 retired**（共 66 条），`cargo xtask check` 6/6。

近期关键能力：

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| `settings.runtime` | implemented | `settings_hot_reload` |
| `traffic.trace` / `rule.trace` | implemented | `traffic_trace_explains_route` / `trace_records_skipped_reason` |
| `traffic.replay` / `traffic.ips` | implemented | `replay_records_result` / `traffic_ips_summarize_clients` |
| `traffic.detail`（含 `geo` 证据） | implemented | `traffic_detail_captures_headers_and_body` / `evidence_carries_bot_components_and_trace_notes` |
| `rule.conditions` | implemented | `rule_conditions_block` |
| `pages.runtime`（站点作用域 + ready） | implemented | `pages_serve_index_and_spa` / `pages_site_scope_applies_site_rules` / `pages_list_reports_readiness` |
| `geo.lookup` / `geo.remote` / **`geo.reload`** | implemented | `bundled_geo_db_resolves_public_ips` / `geo_remote_enrichment_is_async_and_non_blocking` / `geo_reload_keeps_lookups_working` |
| `bot.score`（分项进证据层） | implemented | `bot_score_and_geo_conditions` |
| **`auth.session_probe`** | implemented | `session_probe_never_401` |
| `console.under_attack` | implemented | `under_attack_challenges_unknown_clients` |
| `ban.kernel.nftables` | implemented（可降级） | `ban_kernel_degrades_without_root` |
| `files.manage` | implemented | `files_crud_and_rejects_escape` |
| `profile.avatar` | implemented | `avatar_is_stored_server_side` |
| `waf.crud` / `waf.save_validation` / `waf.site_scope` | **retired** | replacement = `rule.conditions` |
| `rule.rewrite.steps` / `worker.runtime` / `cluster.sync` / `managed_files` / `ota.apply` / `graphql.compat` / `cert.acme` | retired | 见 YAML reason（#17 = `rule.rewrite.steps`，#18 = `cert.acme`） |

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
| 会话探测 | `GET /api/auth/session` **永远 200**（只回 `authenticated`）；前端启动先探测再决定要不要打 `/me`，未登录打开控制台不再留红色 401 |
| 写库隔离 | 数据面写库（流量落库 + `geo_cache`）走独立 `writer_db`（2 连接）；控制面池 `acquire_timeout` 3s 快速失败，慢盘不会拖死面板 |
| 地理 / 评分 | MMDB 随包（DB-IP Lite，CC BY 4.0，附 LICENSE/NOTICE）；未命中异步补询写 `geo_cache`；**unknown 一律放行**；控制台与环回 IP 不做地理判定；评分分项进证据层 |

### 管理面暴露范围（本轮硬约束，#22）

对外监听端口**不挂任何管理面路由**（`public_routes()` 已删除，`router()` 只剩 `console_fallback`）：
除控制台前缀外，一切路径都归数据面。

| 入口 | 路径 | 可达范围 |
| --- | --- | --- |
| 控制台前缀（可在设置里改，`/api` 等保留字会被拒） | `/_console/api/*`、`/_console/health`、`/_console/metrics` | 对外端口；需登录（`health` / `session` 除外） |
| 本地管理端口 `admin_listen` | 根路径 `/api/*`、`/health`、`/metrics` | 仅本机（默认 `127.0.0.1`） |

- 对外端口根路径的 `/api/*`、`/health`、`/metrics` **一律数据面**：有站点/Page 就回源或走规则，
  谁都不接手就是数据面的 **404**（不是管理面的 401）。外部拿不到 `/api/system/info`。
- **写 e2e 必须走 `/_console/api/...`**（本轮把 192 处调用全改了）。新加用例别再打根路径 `/api/*`，
  否则测的是数据面。例外：故意验证「站点自己的 `/api/*` 不被抢走」时用根路径 + 站点 Host。
- ⚠️ **破坏性变更**：外部探活/监控要改指管理端口（`deploy.sh` / `update.sh` 本来就用
  `127.0.0.1:<admin_port>/health`）或控制台前缀（`/_console/health`、`/_console/metrics`）。

---

## 7. 前端设计系统与交互约定

- 颜色/间距/字号/圆角只引用 `styles/tokens.css`；`.vue` 里不写 `#hex`/`rgba`/`opacity` 压灰。
- Naive UI 只通过 `themeOverrides` 映射令牌，不逐组件重画皮肤。
- 弹窗：桌面 560px，手机 `100vw - 16px`；底部按钮在手机上纵向铺满。
- 列表：桌面自绘行/表格，手机卡片；字段带标签，操作单独一行（避免按钮被压扁）。
- 导航：侧栏 6 项 + 手机底栏同源；站点作用域顶部有「返回 + 作用域下拉」。
- 改接口后：`cargo xtask openapi gen` → `pnpm gen:api` → `pnpm build`（C5.4）。
  `frontend/openapi.json` 由 `cargo xtask openapi check` 校验；`frontend/src/api/schema.d.ts` 是生成物，
  别手改——如果在 `/tmp` 的拷贝里跑 `pnpm gen:api`，记得把这两个文件拷回仓库。
- **所有接口都带控制台前缀**：`api/client.ts` 里 `baseUrl: consoleBase`，路径照写 `/api/...` 即可；
  绝对不要改成根路径（对外端口根路径现在是数据面，见 §6）。
- 登录态：`stores/auth.ts` 先 `sessionProbe()`（永远 200）再决定要不要 `me()`，未登录不再刷 401。
- 本轮新增的界面约定：
  - `TrafficView` 详情显示**规则名 / 站点名**（ID 降为副标题）；匹配链耗时用 `durationNs`
    按 ns/µs/ms 自适应展示；条件被跳过时显示 `note`（实际值 + 阈值，unknown 写明「放行」）；
    证据层展示地理与评分分项。
  - `PagesView` 每行有站点归属下拉、`ready` 标记（目录 + `index.html` 都在才算就绪）与「打开」入口。
  - 规则页在站点作用域下要能看到**全局规则**（`rules-scope.spec.ts` 覆盖）。

---

## 8. 已交付的重要提交（近两轮）

| 提交 | 内容 |
| --- | --- |
| `cac069f` | **#22 严格版**：管理面完全收进控制台前缀，对外端口根路径一律归数据面（+ 运维文档、192 处 e2e 改前缀） |
| `5701a88` | CI 触发分支收窄到 `main`、job 名精简（用户直接推的，不属于本轮修复） |
| `46be2e5` | 修完走查 #22–#27 + 补 #19/#20/#21 缺口：路由归属、规则/站点名、`durationNs`、writer 池、Pages `ready`、session 探测、geo 热重载、Pages 站点作用域、证据层 `geo` |
| `f4a8039` | 真人走查首批修复：全局规则可见性 / geo 写放大 / 控制面不再被拖死 |
| `f4cad41` | rustfmt + clippy 清理（修 CI 的 fmt 门禁） |
| `bbce269` | **a15 主体：Pages、GeoIP（MMDB 随包 + 热重载）、爬虫评分** |
| `c8e303b` | 文件管理页面与导航（a14） |

Issue 状态（2026-12-24）：

- 已关闭：#2–#16（历史，逐条证据见 `docs/releases/neo-2.0.0-a8.md`）、**#22–#27（本轮，每条评论带提交号）**。
  #22 先按「Host 归属」关了一次（`46be2e5`），随后被 `cac069f` 的严格版取代并补了评论——**以严格版为准**。
- 仍 open：
  - **#17 改写步骤链**、**#18 ACME**：都是 `capabilities.yaml` 里明确 `retired` 的功能，不是缺陷；
    要做必须先写 ADR（能力状态 `retired → planned → implemented`），再按「迁移 → 数据面 → e2e」推进。
  - **#19 爬虫评分**：本轮补了分项证据 + 匹配链 note；**还差「阈值 runtime 可配置」**；
    反向 DNS 刻意不做（没有可靠数据源，不制造假信号）——如果要做，先在 issue 里确认数据源。
  - **#20 Pages / #21 GeoIP**：实现与评论都已补齐（站点作用域、`ready`、热重载、unknown 记录），
    等确认后可直接关闭。

---

## 9. 未完成事项（按建议顺序）

> Pages（`pages.runtime`）与 GeoIP + 爬虫评分（`geo.*` / `bot.score`）已在 a15 实现并转 `implemented`，
> 设计依据仍是 `docs/adr/0005-files-and-pages.md` 与 `docs/adr/0004-rule-conditions-geo.md`。

### 9.1 #19 评分阈值可配置（建议先做，改动小）

- 现状：阈值是 `backend/src/bot.rs` 里的常量；匹配链 `note` 已写明「得分 vs 阈值」。
- 待做：阈值进 runtime 设置（`schema/rp.model.yaml` → `cargo xtask model gen` → RuntimeCfg → 设置页 + 保存期校验），
  e2e 覆盖「改阈值后同一请求的判定翻转」；能力/文档同步。
- **反向 DNS 刻意不做**：没有可靠数据源，不想制造假信号。要做先在 issue 里确认数据源与缓存策略。

### 9.2 #17 改写步骤链（`rule.rewrite.steps`，retired）

- 现状：rewrite 版只做四种终止动作；改写链没有数据面实现，界面也不提供。
- 要做：先写 ADR（步骤模型、全序与优先级、trace 怎么表达、与 Pages / 缓存 / 回源的交互），能力状态按契约
  `retired → planned（带 issue）→ implemented`，再按「迁移 → 数据面 → e2e → 界面」推进。

### 9.3 #18 ACME（`cert.acme`，retired）

- 现状：证书走 `cert.tls`（自签 + 手动上传），私钥 AES-256-GCM 存 `data/keyring.key`。
- 要做：先写 ADR（签发 / 续期 / 私钥落盘 / 失败退避 / 速率限制 / 回滚），再实现；注意沙箱通常不能联网，
  e2e 要用本地假 ACME 服务，别依赖真实 Let's Encrypt。

### 9.4 收尾与其他

- **#20 Pages / #21 GeoIP**：实现与评论已补齐，确认后可直接关闭。
- 回放不支持二进制 / 分块请求体（会 422，明确拒绝）。
- 前端交互测试 8 个 spec / 28 条，但没有覆盖率门槛（waiver 0004 已关闭）。
- `docs/main-port-plan.md` 是历史计划文档，**不要当成现状**；现状以本文与 `docs/architecture.md` 为准。

---

## 10. 运维与交接注意

1. **凭据**：`origin` 现在是纯 HTTPS URL，**没有**内嵌 token；沙箱里没有任何可用凭据（`gh` 未登录、无 credential helper）。
   上一轮用的 classic PAT 已在对话里出现过多次、等同泄露——**请让用户去 GitHub 撤销**，换 fine-grained PAT（只勾 repo → Contents: Read and write）。
   推送用一次性 URL：`git push "https://x-access-token:$TOKEN@github.com/fzsz-mrjiang32/RouterPlus.git" main`，
   用完立刻 `rm` token 文件；**不要**把 token 写进 remote 或 git config。
2. **git 身份没配**（仓库与全局都没有 `user.name/user.email`）：提交用
   `git -c user.name="Andrew M. Pines" -c user.email="me@mrjiang32.xyz" commit …`；
   但 **`git rebase --continue` 不吃 `-c`**（它内部另起 commit），必须
   `export GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL/GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL`，否则报
   `empty ident name … not allowed`。rebase 中途失败时改动仍在暂存区：手工 `git commit -F <msg>` 再 `git rebase --continue`。
3. **推送可能被拒**：远端可能被别人直接推（本轮就遇到 `5701a88 Update ci.yml`）。先 `git fetch <url> main` 看差异，
   再 `git rebase FETCH_HEAD`（只动 ci.yml 时无冲突）。用显式 URL 推送**不会**更新 `origin/main` 跟踪引用，
   推完可 `git fetch <url> main:refs/remotes/origin/main` 同步。
4. **`/tmp` 会被清空**：提交信息文件（`commit -F`）、token 文件、pnpm store、前端拷贝都可能消失，写完尽快用。
   沙箱/预览数据都在 `/tmp`；**持久数据只在 `data/`（含 `keyring.key`，必须与 `routerplus.db` 一起备份）**。
5. **沙箱构建**：Rust 工具链可能要重装（`rustup --profile minimal --component rustfmt --component clippy`），CI 用 stable；
   workspace inode / 磁盘紧张，用
   `CARGO_TARGET_DIR=/home/user/rp-target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0`；
   前端 `pnpm install --store-dir /tmp/pnpm-store`，必要时把 `frontend/` 拷到 `/tmp` 跑测试与构建，
   跑完把 `frontend/openapi.json` 与 `frontend/src/api/schema.d.ts` 拷回仓库（它们是门禁校验对象）。
6. **破坏性变更（#22）**：对外端口根路径的 `/api/*`、`/health`、`/metrics` 不再由 RouterPlus 应答；
   探活 / 监控走管理端口或 `/_console/*`。发布说明必须带这条（已写进 a15 release note）。
7. 发布：`deploy.sh` / `update.sh`（两者都探 `127.0.0.1:<admin_port>/health`，不受 #22 影响）；
   `version.json` 的 `versionCode` 只增；只发布 `linux-x86_64`。
8. 每次发布前：`cargo xtask check` 6/6、`cargo test`、`pnpm test`、`pnpm build`；
   release note 四段；回滚演练记录进 release note（C9.5）。
9. 改模型：`schema/rp.model.yaml` → `cargo xtask model gen` → OpenAPI → `pnpm gen:api`；
   不要手改 `models_gen.rs` / `schema/generated/columns.json`。
10. **本轮实际工作节奏**（照着走最省事）：issue → 定位 → 改代码 + 补 e2e → 六道门禁 + 全量测试 →
    用指定身份提交 → 推送 → issue 评论带提交号 / 关闭 → 盯 CI 到 success 再收工。

---

## 11. 常用命令速查

```bash
# 一次跑完全部验证（本轮实际用的顺序）
export PATH="$HOME/.cargo/bin:$PATH" CARGO_TARGET_DIR=/home/user/rp-target \
       CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
cargo fmt    --manifest-path backend/Cargo.toml --all -- --check
cargo clippy --manifest-path backend/Cargo.toml --all-targets -- -D warnings
cargo run --quiet --manifest-path xtask/Cargo.toml -- check   # 六道门禁 6/6（含 openapi check）
cargo test  --manifest-path backend/Cargo.toml                # 57 单测 + 71 e2e
(cd frontend && pnpm install --store-dir /tmp/pnpm-store && pnpm test && pnpm build)  # 8 spec / 28 条

# 六道门禁（单独跑）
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
- `docs/security.md` —— 会话、代理信任、私钥加密、**对外端口管理面暴露范围（#22）**
- `docs/pages.md` —— Pages 站点作用域、`ready`、打开入口
- `docs/geoip.md` —— MMDB 随包、热重载、证据层与匹配链 note、unknown 放行
- `docs/files.md` —— 托管文件根目录、上限与路径规则
- `docs/waf.md` —— WAF 已并入规则条件的映射表（表已随 0016 删除）
- `docs/rule-semantics.md` —— 匹配顺序与动作
- `docs/capability-model.md` —— 能力模型与状态流转（retired → planned → implemented）
- `docs/release-process.md` —— 版本号、迁移 up/down 约定、release note 四段
- `docs/main-port-plan.md` —— **历史**计划文档，不要当现状
- `docs/adr/0001-engineering-gates.md`、`0002-rule-order-priority-first.md`
- `docs/adr/0004-rule-conditions-geo.md` —— Geo / 评分（已实施，剩阈值可配置）
- `docs/adr/0005-files-and-pages.md` —— Pages 设计（已实施）
- `docs/releases/neo-2.0.0-a*.md` —— 每个版本的变更/迁移/回滚/已知问题（a15 含 #22 破坏性变更）