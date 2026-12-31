# RouterPlus 仓库纪律指南

> 目标不是「让 CI 变绿」，而是堵住「测试全绿、用户一用全是 bug」的缝隙。
> 本文所有门禁都已落到可执行命令；所有规则编号都能在 `xtask` 或测试名里搜到。

- 适用版本：`version.json` `neo-2.0.0-a17`（versionCode 217）
- 基线事实（纠正外部评估报告「几乎没有自动化测试」的误判）：本轮开始前已有 75 条 Rust e2e、74 条后端单测、30 条 Vitest、6 道 `xtask` 门禁；本轮补强后为 **86 条 e2e + 82 条后端单测 + 8 条 xtask 单测 + 30 条 Vitest + 7 道 xtask 门禁**（含 9 处编译期 `const` 断言）。

---

## 1. 测试分层与验收口径

| 层 | 落点 | 测什么 | 禁止拿什么替代 |
| --- | --- | --- | --- |
| 编译期断言 | `backend/src/**` 的 `const _: () = assert!(...)` | 危险常量的量纲与上下界（TTL、容量、body/上传上限、评分量纲、版本非空） | 禁止写恒真断言凑数；每条必须注释「防的是哪次回归」 |
| 单元 | `backend/src/**`、`xtask/src/**` 的 `#[cfg(test)]` | 纯函数、边界输入、归一化、哈希/头处理、采样分布、错误码映射 | 不能拿纯函数单测代替真实 HTTP/SQLite 链路 |
| 集成 e2e | `backend/tests/api.rs` | 真 axum 进程 + mock 上游 + 独立 SQLite tempdir；跨模块数据流、鉴权矩阵、落库与热重载 | 不能用 HTTP 200 代替状态验证；不能用 mock 掉 `store` 的测试代替落库验证 |
| 浏览器交互 | `frontend/src/**/__tests__/*.spec.ts` + 人工走查 | 组件渲染、字段级校验、loading/二次点击、viewer 只读、竞态守卫、375px 可达性 | `pnpm build` 和 `tsc` 只证明能编译，不证明能用 |
| 压测 | `backend/target/debug/storm` + `/tmp/rp-qa-*` 临时实例 | 与 §4 基线同机同构建相对比较、尾延迟、panic 与丢弃计数 | debug 构建的绝对 RPS 不能当生产容量承诺 |

### 1.1 「反假成功」断言规则

1. **每个写操作必须再观测一次真实状态**：写站点 → `GET /api/sites` 确认字段 + 发一个真实 Host 请求确认流量路由；保存设置 → 重读 `GET /api/settings` 或重启后重读；删除 → 再查列表/详情确认 404；冲突/被拒 → 再发一次读请求确认原数据未被改动。
2. **禁止只断言 HTTP 200 或文案子串**：`200` 只能作为前置条件；关键结论必须是数据库行、上游实际收到的头、缓存命中计数、或下次请求的实际响应内容。
3. **禁止注释掉断言、`.skip`、`it.todo`、`#[ignore]` 来「修绿」**：`D-TEST-SKIP` 会直接报红，确实要暂缓的必须走 `docs/waivers/` 且写明到期日。
4. **错误也要验字段**：422 必须验 `error.code` + `error.field`；409 必须验 `error.conflict.{kind,id,name}`；401/403/404 不能只看状态码，不能返回 `200 + ok:false`（`capabilities check` 兜底）。

### 1.2 时间断言的确定性写法

绝对墙钟阈值在同一台机器上会随并发和 CPU 争抢漂移。本轮真实反例：`geo_burst_does_not_starve_the_control_plane` 原断言 `started.elapsed() < 2s`，单跑 1.94s、并发 2.306s、串行 3.206s——它测的是 Argon2 与并发测试的 CPU 噪声，不是被测属性。

确定性写法（已落地在 `backend/tests/api.rs`）：

1. **先分离信号与噪声**：用不涉及 Argon2 的 DB 探针 `GET /_console/api/auth/session`（查 `sessions` 表，且必须断言 `authenticated == true`，因为该接口遇 DB 错误会返回 200 + false）。
2. **先测基线、再测扰动后**：各取 3 次中位数，断言 `post_max <= max(baseline * 8, 1s)`；池被饿死时 `acquire_timeout=3s` 会直接失败（500 或 `authenticated=false`），检测力不降反升。
3. **多次登录只验「都成功 + 无挂死」**：连续 3 次 200、无 500，挂死上限给到 15s 作为兜底，而不是卡着 2s 赌 CPU 不忙。
4. **测试引导阶段隔离**：`HARNESS_BOOT` 信号量限制同时初始化 2 个实例，`connect_for_test` 对 SQLite 瞬时锁等待做 5 次有限退避重试（`acquire_timeout=3s < busy_timeout=5s`，`backend/src/db.rs:17,22`）；生产池的 fast-fail 语义不动。

---

## 2. 典型不合规清单与对应门禁

| 编号 | 触发条件 | 影响组件 | 根因 | 自动化检查 | 修复方式 |
| --- | --- | --- | --- | --- | --- |
| S-01 | Under Attack 挑战页通过一次后下一个子资源又 503 | `attack.rs:116-126`、`proxy.rs:225` | nonce 校验即消费；表无上限且每请求全表 `retain` | `challenge_nonce_allows_consecutive_subrequests`、`challenge_nonce_is_bound_to_client_ip`、单测 4 条、`const` TTL/上限断言 | nonce 绑定 IP、窗口内可复用、TTL 120s、上限 50 万、仅触顶清理 |
| S-02 | 采样率 < 1 时写库任务 panic 后流量明细永久为空 | `traffic.rs:247`、`traffic.rs:129-159` | `i as u64 * 1442695040888963407` 普通乘法在第 14 条溢出 | `sample_rate_below_one_does_not_panic_on_large_batches`、`default_sample_rate_lands_traffic_without_panic`（分两批验明细继续增长）、`const` 乘数量级断言 | `wrapping_mul` + 具名常量 |
| S-03 | 伪造 `X-Real-IP` / `Forwarded` 被透传给上游 | `proxy.rs:508-518`、`upgrade.rs:124-130` | 剥离表只覆盖逐跳头，来源头未重写 | `forwarding_headers_are_sanitized`、`forwarded_proto_reflects_client_side_scheme`、`forward_headers_strips_hop_by_hop_and_connection_named` | 全部来源头按真实 `client_ip` 重写，逐跳头与 `Connection` 点名头剥离 |
| S-04 | `X-Forwarded-Proto` 谎报上游协议 | `proxy.rs:527-534` | 用上游 URL scheme 而不是入口 scheme；`X-Forwarded-Host` 丢端口 | `forwarded_proto_reflects_client_side_scheme`、`forwarded_proto_uses_client_scheme_not_upstream` | `forward` 增加 `client_scheme`，取入口 TLS 状态；`X-Forwarded-Host` 保留完整 Host |
| S-05 | 认证后把 `directoryUrl` 指向内网造成 SSRF / 错误文本回显 | `acme.rs:122-128,223,276` | 只查 `starts_with("http")` | `acme_rejects_private_directory_url`、`acme_requires_admin_and_hides_internal_errors`、单测 `public_ip_check_rejects_internal_ranges` | scheme 白名单 + DNS 解析后公网 IP 校验 + `acme_allow_private_directory` 默认 false + 固定失败文案 |
| S-06 | 未登录读 `dataDir` 与全部 API schema | `admin/mod.rs:359-366` | 两个接口挂在 `public` 路由上 | `system_info_reports_runtime_paths`、`openapi_document_matches_routes`（均先断言未登录 401） | 移入 `protected`；`/health` 与登录探针仍公开 |
| S-15 / S-17 | ACME 账户私钥 0644 / `certs:write` Key 触发签发 | `acme.rs:248,371`、`acme.rs:440` | 缺 `ensure_admin` 与权限收紧 | `acme_requires_admin_and_hides_internal_errors` 验 `0600` 与 403 | 写后 `set_permissions(0o600)` + `ensure_admin` |
| T04 Host 静默接管 / 双提交 | 后建同 Host 站点抢走流量；重复点创建建出重复行 | `admin/sites.rs`、`state.rs:conflicts` | 保存期无权威冲突判定 | `site_host_conflict_returns_409`、`site_host_conflict_preserves_original_traffic` | `SiteTable::conflicts` 409 + `conflict` 字段；再查列表与上游命中确认原站点不受影响 |
| 连点 DELETE | 一次删除发多条 DELETE，第二条报 404 误显示「请求失败」 | `ConfirmDanger.vue`、`api/index.ts` | 缺 loading/disabled 守卫 | `confirm-danger.spec.ts` + `D-TEST-SKIP` | 确认按钮 `loading` + `disabled`；后端 404 归因为「已经不存在」 |
| 静态绿点 | 探不到 `/health` 仍写死「运行中」 | `AppSidebar.vue:74` | 状态文案不与探活绑定 | `D-STATIC-STATUS` | 由 `healthOk` + `v-if` 守卫，探不到就不显示 |
| 文案裸枚举 / AI 味 | 界面出现 `block`/`hit`/`miss`、`一键`/`即将支持` | `frontend/src/**/*.vue` | 内部术语与承诺未来文案直出 | `D-UI-WORD` / `D-UI-ENUM`（`xtask discipline check`） | 术语表改写；证据层原文与技术精度例外写 `docs/waivers/discipline-allowlist.txt` |
| 硬编码色值 / `!important` | `.vue` 里写 `#fff` 或 `width: 84px !important` | `frontend/src/**/*.vue` | 绕过 `tokens.css` | `D-UI-COLOR` / `D-UI-IMPORTANT` | 改用令牌变量；确需覆盖改令牌而非 `!important` |
| 新增视图无测试 / 测试侥幸 | 新 `.vue` 没有 spec；注释掉 `expect`、`.skip` | `frontend/src/**` | 赶工绕过验证 | `D-TEST-VIEW` / `D-TEST-SKIP` | 补 spec 或登记到期豁免；恢复断言 |
| 前后端口径漂移 | botScore 七档默认值、上传/缓存体上限前后端不一致 | `bot.rs`、`config.rs`、`files.rs`、`SettingsView.vue`、`FilesView.vue` | 两处手抄常量 | `D-CONSISTENCY`（核对 8 组） | 前端只以接口下发的 runtime 设置为准；默认值改动前后端同步改 |
| 模型/契约漂移 | 新增路由未登记、生成物过期、单文件超 600 行 | `capabilities.yaml`、`models_gen.rs`、`openapi.json` | 手工维护第二份清单 | `capabilities check` / `model check` / `openapi check` / `size check` | 按 02-architecture §3.7 的生成链重跑 |

---

## 3. UI 文案与交互纪律

1. **说人话、不承诺未来**：禁用词见 `xtask/src/discipline.rs::BANNED_UI_WORDS`（一键 / 赋能 / 无缝 / 极致 / 即将支持 / 敬请期待 / 下一版 / 智能 / 轻松 / 强大）。禁用词检查先剥离 HTML 注释、`<script>`、`<style>` 与模板插值 `{{ }}`，只扫文本节点与 `title` / `placeholder` / `aria-label` / `alt`。
2. **不用形容词代替后果**：写「这个域名已被站点 demo(#3) 占用」而不是「配置冲突」；写「空上游会返回 502」而不是「请正确配置」。错误公式：发生了什么 + 改哪一格 + 改成什么；不用「系统」「操作」当主语，不用感叹号与「抱歉」。
3. **不用裸英文枚举**：`block` / `mock` / `hit` / `miss` / `bypass` / `WAF` / `Upgrade` / `ua~` 不得进入用户可见文本。证据层展示的原始请求/响应值与 02-architecture §7.6 的三句技术精度文案走白名单，白名单按路径前缀最小授权且写明理由。
4. **写操作三件套**：`loading` 状态 + 提交期间禁用按钮 + 字段级错误显示在对应控件下（`.n-form-item-feedback`），错误码来自后端 `error.field`。危险操作先确认并写清影响面（删除站点列实际规则数/页面数，证书不删）。
5. **viewer 只读可见性**：`canWrite` 由 `auth.role` 单一派生，所有写入口 `:disabled="!canWrite"`、危险入口 `v-if="canWrite"`；viewer 会话的 Network 面板除 GET/HEAD 与自身资料操作外应为 0 个写请求。
6. **移动端可达性**：375×667 视口下，全局 9 个 + 站点 6 个入口 ≤2 次点击可达；弹窗不溢出视口；底部 dock 留出 `var(--dock-h)` 安全距离；写操作结果有可见反馈。

---

## 4. 性能红线与压测回归口径

基线来自 `docs/upgrade/02-architecture.md` §2.2–§2.4（`/tmp/rp-arch/rp.toml`，debug 构建 `backend/target/debug/rp` 与 `backend/target/debug/storm`，5 vCPU / 8GB，每档 5 秒，mock 上游关 Nagle）：

| 场景 | 基线（并发 100，除注明） | 红线（回归判定） |
| --- | --- | --- |
| P 回源无缓存 | 6790 RPS，p99 43ms | < 基线 70% 判回归 |
| C 缓存命中 | 19384 RPS，p99 21ms | 命中应显著高于回源（≥ 2x） |
| S 静态 Pages | 14848 RPS，p99 23ms | 不低于缓存命中的 50% |
| E 规则拦截 | 22259 RPS（全 403） | 短路径短路不应慢于回源 |
| U1 限速模式 | 21280 RPS（p99 20ms） | 作为挑战模式的对照基准 |
| U2 挑战模式 | 2170 RPS，p99 97ms（旧 nonce 一次性 + 全表 retain） | 修复后应 ≥ 限速模式的一半 |
| R 规则规模 | 0→200→500 条：6310→4021→3350 RPS（-47%） | 500 条不低于 0 条的 45% |
| 落库链路 | `sample=1.0` 时丢弃率 98.7%，`DELETE FROM traffic_agg` 2.88s | 默认 `0.05` 下 `rp.log` 不得出现 `panicked` |

复测口径：新二进制 `cargo build --manifest-path backend/Cargo.toml --bins`，实例放 `/tmp/rp-qa-*`，不覆盖 `/tmp/rp-arch` 基线数据；同机同并发同秒数；每档记录 `reqs / err / rps / p50 / p95 / p99 / status 分布 / CPU% / RSS`。本轮复测数值与对照表见 `docs/upgrade/03-qa-report.md` §3。

---

## 5. 提交前自检表与 waiver 规则

```bash
cargo fmt --manifest-path backend/Cargo.toml --all -- --check
cargo fmt --manifest-path xtask/Cargo.toml --all -- --check
cargo clippy --manifest-path backend/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path xtask/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path backend/Cargo.toml                 # 并发 + 串行各一次（串行加 -- --test-threads=1）
cargo test --manifest-path xtask/Cargo.toml
cargo run --manifest-path xtask/Cargo.toml -- check           # 7 道闸
cargo run --manifest-path xtask/Cargo.toml -- discipline check
cd frontend && pnpm test && pnpm build
```

自检项（人工逐条打钩）：
- [ ] 每个新写操作都有「再查库/再请求」的状态变化断言，没有只断言 200；
- [ ] 没有新增绝对墙钟时间断言；没有注释断言 / `.skip` / `#[ignore]`；
- [ ] 新增 `.vue` 有对应 spec（或已登记到期豁免），无禁词 / 裸枚举 / 硬编码色值 / `!important`；
- [ ] 涉及健康/运行态的界面状态绑定了 `/health` 或会话探针；
- [ ] 前后端共享的阈值/上限没有两处写死的不同数值；
- [ ] 危险操作有 loading + 禁用 + 实际影响面说明；viewer 下写入口不可点；
- [ ] 变更常量时同步检查/更新 `const _: () = assert!(...)`；
- [ ] 跑过 §6 人工走查受影响项。

### waiver 规则

- **能豁免**：UI 文案技术精度例外、证据层原文白名单、遗留视图未补 spec、明确排期且不影响安全/真实性的性能债。
- **不能豁免**：M1（真实优先）、C7（安全）；`waivers check` 会硬拒 `violates: M1` 或 `C7`（`xtask/src/waivers.rs:48-52`）。
- **怎么登记**：
  - 通用路径例外写 `docs/waivers/discipline-allowlist.txt`，格式 `规则编号:路径前缀`，每条必须写理由；
  - 有期限的例外在 `docs/waivers/` 新增 md，头部 frontmatter 必须含 `violates:`、`expires:`（YYYY-MM-DD）、`owner:`；若要豁免 discipline 门禁，还要写 `discipline_rules:` 与 `discipline_paths:`（`xtask/src/waivers.rs::discipline_exemptions`）；
  - 到期未关闭 = 红主干；关闭时删文件并在同一 PR 贴出补救证据。
- **谁负责**：`owner` 字段指定的人；无 owner 的豁免视为无效，不予登记。

---

## 6. 人工走查清单

1. **空库首屏**：首次启动无站点、无流量 → 显示空状态与「新建站点」，不出现 CPU/内存 KPI 假数据，不报错。
2. **建站向导 5 步**：第 1 步 Host 冲突指名占用者并阻断；第 2 步目录留空给出「会把 data/files 下所有文件挂出去」告警；第 3 步 `tlsListen` 为空时只给阻断提示与「跳过」，不暗示一键 HTTPS；第 4 步 readiness 清单来源真实；第 5 步结果可复制 `curl -I` 且真的能访问。串行失败时保留已成功项并提供重试，不静默回滚。
3. **删除站点**：确认框列出实际规则数/页面数且不含证书；连点确认只发 1 条 DELETE；删除后列表与流量不再出现该站点。
4. **查看者登录**：`viewer` 账号登录后所有写按钮禁用/隐藏；Network 面板除 GET/HEAD 与自身资料操作外 0 个写请求；直接调写接口返回 403。
5. **375×667 移动端**：全局 9 入口 + 站点 6 入口 ≤2 次点击可达；表单弹窗和证据详情抽屉不横向溢出；底部 dock 不遮住最后一行操作。
6. **Under Attack 开启后子资源加载**：开 `challenge` 后浏览器首次访问拿到挑战页、写 cookie、刷新；`index.html` 与其 3 个以上子资源连续加载都 200，不再被打回 503；换来源 IP 复用同一 cookie 必须重新挑战。
