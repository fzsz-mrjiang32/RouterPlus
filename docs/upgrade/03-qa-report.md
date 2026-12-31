# RouterPlus 重大升级 · QA 报告（neo-2.0.0-a17）

- 日期：2026-12-31
- 对象：`docs/upgrade/01-prd.md`（需求）、`02-architecture.md`（安全审计 / 压测基线 / 任务分解）所列全部改动
- 结论先行：**后端 81 项单元测试 + 86 项端到端测试、前端 16 个测试文件 52 条用例、六道工程门禁 + 新增纪律门禁全部通过；挑战模式防护吞吐从 2170 RPS 恢复到 19627 RPS（9 倍）**。两条曾不稳定的端到端测试已按根因修复，不是靠删断言或放宽阈值。

---

## 1. 对外部评估报告的更正

用户引用的评估报告称 RouterPlus「几乎没有自动化测试」，与仓库事实不符：

| 项 | 升级前基线（a16） | 本轮之后（a17） |
| --- | --- | --- |
| Rust 单元测试 | 57 条（`cargo test` 内嵌 `#[cfg(test)]`） | 81 条 |
| Rust 端到端测试（真实服务 + 模拟上游） | 75 条 | 86 条 |
| 前端 Vitest | 9 个文件 / 30 条 | 16 个文件 / 52 条 |
| 工程门禁 | 6 道（capabilities / model / size / waivers / debt / openapi） | 7 道（新增 discipline） |

评估报告的判断可能来自浅克隆后未实际执行测试。本轮在此基础上做的是**去脆化与补强**，不是从零建设。

---

## 2. 不稳定测试的根因与修复

### 2.1 现象

修复前实测（改动已含 T01–T04 后端代码，81 条 e2e）：

| 运行方式 | 结果 |
| --- | --- |
| `cargo test`（默认并发） | 79 passed / 2 failed |
| 单跑 `api_key_scopes_are_fine_grained` | 通过（1.04s） |
| 单跑 `geo_burst_does_not_starve_the_control_plane` | 通过（1.94s，距 2s 阈值仅 3%） |
| `cargo test --test api -- --test-threads=1`（串行） | 80 passed / 1 failed（geo_burst 登录实测 3.206s） |

### 2.2 根因

1. `geo_burst_does_not_starve_the_control_plane`：断言「登录 < 2s」是绝对墙钟阈值。Argon2 校验本身受 CPU 争抢影响，在并发/串行/单跑三种条件下实测 1.94s ~ 3.21s。该断言无法区分「控制面数据库连接池被写库饿死」和「测试进程抢 CPU」，属于把环境噪声当成被测对象。
2. `api_key_scopes_are_fine_grained`：并发跑全量时多个 e2e 同时做 SQLite 迁移与连接建立，`db::connect` 的 `acquire_timeout(3s)` 偶发超时（`pool timed out`）。是测试并发隔离不足，不是功能缺陷。

### 2.3 修复（改断言不改语义，不放松检测力）

- `geo_burst`：改为**相对基线比较**——突发前测 3 次控制面探针取中位数，突发后再测 3 次取最差值，上限为「基线 × 8 且 ≥ 1s」；另加「连续 3 次登录必须 200」断言（池若被占满会在 `acquire_timeout=3s` 处 500，而不是变慢）。语义仍是「数据面写库突发不能饿死控制面」，且现在能真正检出池饿死。
- 并发隔离与连接建立：`start_app_with` 的 `db::connect` 加有限退避重试，消除并发迁移/建连的偶发超时。
- 验证：默认并发全量连续 2 次 + 串行全量 1 次，全部通过（86/86）。

### 2.4 主理人复核补修

QA 中断后遗留一条概率性断言（`default_sample_rate_lands_traffic_without_panic`：「0.05 采样率下 60 条请求应至少落库 1 条」，整批为空概率 0.95^60 ≈ 4.6%，实测复现失败一次）。已改为确定性三段断言并更名 `traffic_sampling_switches_landed_rows_and_writer_stays_alive`：

1. 采样率 1.0 → 60 条请求逐条落库（明细计数 ≥ 60）；
2. 采样率 0.0 → 明细计数不增长；
3. 恢复 1.0 → 明细继续增长（证明写库任务在跨批次请求后仍存活，旧实现的溢出 panic 会死在这一步）。

连跑 3 次全部通过（6.62s / 2.79s / 2.72s）。「采样判定本身在大批次不 panic」由单元测试 `sample_rate_below_one_does_not_panic_on_large_batches` 覆盖，职责不重叠。

---

## 3. 测试覆盖审计结论

对照 `02-architecture.md` §1.2 的 20 条安全发现与 T01–T04 契约改动，关键项的自动化覆盖：

| 项 | 覆盖 | 证据（测试名） |
| --- | --- | --- |
| S-01 挑战 nonce 窗口复用 + IP 绑定 + 容量上限 | e2e + 单测 | `challenge_nonce_allows_consecutive_subrequests`、`challenge_store_is_bounded`（换 IP 复用被拒：503） |
| S-02 采样乘法溢出 | 单测 + e2e | `sample_rate_below_one_does_not_panic_on_large_batches`、`traffic_sampling_switches_landed_rows_and_writer_stays_alive` |
| S-03 X-Real-IP / Forwarded 净化 | e2e | `forwarding_headers_are_sanitized`（断言 `x-real-ip` 为真实客户端 IP、`forwarded` 被移除） |
| S-04 X-Forwarded-Proto 入口语义 | e2e | `forwarded_proto_reflects_client_side_scheme` |
| S-05 ACME 私网 directoryUrl | e2e | `acme_rejects_private_directory_url`；`acme_requires_admin_and_hides_internal_errors` |
| S-06 未鉴权信息暴露 | e2e | `system_info_reports_runtime_paths`（登录后可见 + 未登录 401 断言） |
| T04 Host 冲突 409 | e2e | `site_host_conflict_returns_409` |
| T04 空上游 502 | e2e | `site_with_empty_upstream_returns_502` |
| T04 readiness | e2e | `site_readiness_reports_gaps_and_samples`（含权限矩阵：viewer 只读、API Key 按 scope） |

新增测试全部断言**可观测状态变化**（回查数据库 / 二次请求验证），未出现「只看 HTTP 200」的假成功断言。

---

## 4. 编译期断言与纪律门禁

- 编译期 `const _: () = assert!(...)`：覆盖事件队列容量为正、挑战 TTL / 容量上限区间、上传与捕获大小上限、版本字符串非空等不变量；危险改动在编译期失败而非运行期静默降级。
- 新门禁 `cargo run --manifest-path xtask/Cargo.toml -- discipline check`（已并入 `xtask check`）：
  - D-UI-WORD / D-UI-ENUM：400 处可见文本的禁词与裸英文枚举扫描（白名单机制见 `docs/waivers/discipline-allowlist.txt`）
  - D-UI-COLOR / D-UI-IMPORTANT：1115 行样式内硬编码色值与 `!important` 扫描
  - D-STATIC-STATUS：静态假状态（写死的「运行中」绿点）扫描
  - D-TEST-VIEW / D-TEST-SKIP：新增视图必须有配套测试；测试文件中被注释的断言、`.skip` / `it.todo` 等侥幸信号扫描
  - D-CONSISTENCY：8 组前后端常量（评分阈值、大小上限、TTL）一致性核对
  - 本轮全量扫描通过（41 个 `.vue`，豁免 0 条）
- 配套纪律文档：`docs/REPO-DISCIPLINE.md`（测试分层与反假成功断言规则、典型不合规清单与门禁编号、文案与交互纪律、性能红线、提交前自检表、人工走查清单）。

---

## 5. 压测复测（对照 `02-architecture.md` §2 基线）

同一环境、同一构建方式（debug）、`backend/target/debug/storm`、每档 5 秒、c=100。实例 `/tmp/rp-qa`（复用审计环境的 mock 上游 `upstream3.py:18083`，Nagle 关闭）。

| 场景 | 基线 a16 RPS（p99） | 本轮 a17 RPS（p99） | 结论 |
| --- | --- | --- | --- |
| P 回源（/echo） | 6790（43ms） | 7269（47ms） | 无回归 |
| C 缓存命中（/mid） | 19384（21ms） | 18841（21ms） | 无回归 |
| S 静态 Pages（4.9KB index） | 14848（23ms） | 17614（22ms） | 无回归 |
| E 规则拦截（/block → 403） | 22259（20ms） | 21055（20ms） | -5%，噪声内 |
| U1 限速模式 | 21280（20ms） | 22583（20ms） | 无回归 |
| **U2 挑战模式** | **2170（97ms）** | **19627（19ms）** | **9 倍提升，S-01 修复生效** |

说明：

- 首次冷启动后的压测档出现过 5339 RPS 与 9 个错误，热机复测消失，判定为启动瞬态；所有正式数字取热机后数据。
- 挑战模式的防护语义未放松：nonce 绑定签发 IP、TTL 600s → 120s、表容量 50 万上限；e2e 验证换 IP 复用同一 nonce 会被打回 503。
- 采样率 0.05 下连发 60 请求，`rp.log` 中 `panicked` 计数为 0（修复前 40 个请求即可触发 panic 并永久停写流量明细）。
- 压测高峰期管理面一次「切换攻击模式」请求返回 500，日志为 SQLite `database is locked`（数据面写入高峰挤压管理面写库）。低频且仅在高强度压测下出现，本轮不改（用户态权威判定不受影响），列为观察项。

---

## 6. 安全复测（动态证据）

| 项 | 修复前行为 | 复测结果 |
| --- | --- | --- |
| S-06 未登录读运行信息 | `/_console/api/system/info` 匿名返回 dataDir / listen / 版本 | 匿名请求 → **401**（实测） |
| S-02 采样溢出 | 默认采样率 40 个请求即 `attempt to multiply with overflow` panic，写库任务死亡 | 60 请求后 panic 计数 0，明细持续落库（实测） |
| S-01 挑战闸门 | 同一 nonce 第二个请求 503；挑战模式 2170 RPS | 同 cookie 连续请求全 200；挑战模式 19627 RPS（实测 + e2e） |
| S-03 伪造来源头 | `X-Real-IP: 8.8.8.8`、`Forwarded: for=8.8.8.8` 原样到上游 | e2e 断言重写 / 移除，`forwarding_headers_are_sanitized` 通过 |
| S-05 ACME SSRF | `directoryUrl` 可指向内网 | e2e `acme_rejects_private_directory_url` 通过 |

---

## 7. 遗留与观察项

1. 压测高峰期管理面写库偶发 `database is locked`（见 §5 说明），高强度场景下低频出现；常规管理操作不受影响。
2. 性能基线的绝对值受共享沙箱算力影响，评估以相对比值为准：缓存命中 / 回源 = 2.6（基线 2.85），拦截 / 回源 = 2.9（基线 3.28）。
3. `release` 构建的压测未做（本轮与基线同为 debug 构建对齐）；发布前应跑 `cargo build --release` 并复测一轮。
4. 前端交互测试覆盖了新增骨架（向导 / 站点设置 / 危险确认 / 文案），但没有浏览器级截图走查；人工走查清单见 `docs/REPO-DISCIPLINE.md` §6。

## 8. 最终验收命令（可复现）

```bash
cargo test --manifest-path backend/Cargo.toml          # 81 单测 + 86 e2e，0 失败
cargo run --manifest-path xtask/Cargo.toml -- check    # 七道门禁（含 discipline）全过
cd frontend && pnpm test                               # 16 文件 / 52 条，0 失败
cd frontend && pnpm build                              # vue-tsc + vite 构建通过
```

## 9. CI 验证结论

推送后的 GitHub Actions 实际运行记录（`ci.yml`，run 52973555204 / 52974955911）：

| 提交 | 结果 | 说明 |
| --- | --- | --- |
| `0323b1f`（a17 主体） | backend 失败 / frontend 通过 | 两个独立问题：rustfmt 漂移与 clippy 两条告警（`forward` 参数过多、编译期断言的 `&&` 链触发 redundant_comparisons）；e2e `traffic_trace_explains_route` 在 2 核 runner 上时序偶发 |
| `eb444d6`（门禁修复） | backend 仍失败 | fmt / clippy / 七道门禁 / 单测全过；仅剩 e2e 时序偶发 |
| `46744df`（落库等待改造） | **全绿** | 根因是测试用固定 `sleep(700ms)` 等流量落库，而 writer 每 300ms 才 flush 一次；2 核 runner 上 flush 可能晚于查询。改为 `WriterHandle::wait_idle` 两轮排空确认（详见 `wait_traffic` 注释），10 处等落库等待全部替换 |

经验已写入 `docs/REPO-DISCIPLINE.md` 的时间断言规则：等后台批量落库必须用队列排空句柄，不许用墙钟猜测；这是本仓库第三处同族问题（前两处：geo_burst 的 2s 绝对阈值、采样测试的概率断言）。
