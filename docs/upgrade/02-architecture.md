# RouterPlus 重大升级 · 技术方案（安全审计 / 压测基线 / 前端方案 / 任务分解）

- 文档：`docs/upgrade/02-architecture.md`，输入为 `docs/upgrade/01-prd.md`（v1）+ 仓库源码 `neo-2.0.0-a16`（`version.json` versionCode 216）
- 角色：架构师。本文只做设计、审计与分解，不含业务代码改动
- 证据约定：所有结论都带 `文件:行号`；标注「动态复现」的条目在本次审计的临时实例上实跑过（实例配置见 §2.2，复现脚本见 §2.6、附录 B）；标注「代码级确认」的条目只做了静态确认且说明了为什么没动态复现
- 临时实例数据全部在 `/tmp/rp-arch`，未触碰仓库数据目录

---

## 0. 摘要

| 项 | 结论 |
| --- | --- |
| 安全 | 9 个攻击面全部过了一遍，共 20 条发现：高 1 条（S-01）、中 9 条、低 10 条；另有 14 个关键面核实无问题（含 SQL 注入、路径穿越、CSRF、viewer 越权写、请求走私、私钥回显、证据层 XSS）。Top3 按风险排序：①S-01 高｜Under Attack 挑战 nonce 一次性消费导致防护模式自伤式崩溃（动态复现，100 并发达 2170 RPS、p99 97ms）；②S-02 中｜默认采样率下流量落库后台任务整数溢出 panic 死亡，之后所有流量明细/聚合永久丢失（动态复现）；③S-03 中｜上游信任边界不闭合：`X-Real-IP` / `Forwarded` 原样透传给上游，攻击者可伪造来源 IP（动态复现） |
| 压测 | 调试构建、2 核占用下的基线：回源 6.3~6.8k RPS（100 并发 p99 43ms）、缓存命中 19.4k RPS、静态 Pages 14.8k RPS、规则拦截 22.3k RPS；三条拐点：规则数 0→500 掉 47% RPS；挑战模式比限速模式掉 90% RPS；采样率 1.0 时 98.7% 流量事件被丢弃 |
| 前端 | 信息架构三组 9 项 + 站点作用域 6 项；新增 3 条前端路由（`settings`、`site-pages`、`site-settings` 视图切换）；后端只新增 1 条接口（`GET /api/sites/{id}/readiness`）+ 2 处校验放宽/收紧（Host 冲突 409、redirect 站点允许空上游）；`POST /api/sites/bootstrap` 本轮不做 |
| 任务 | 12 个任务（T01–T12）按 5 个优先级层排列；P0 共 8 个（T01–T08），其中安全 3 个、契约 1 个、前端骨架 4 个 |

> 关于任务数：本项目角色规范里对「从零设计一个应用」给的默认上限是 5 个任务；本轮是 4 条并行工作流（安全 / 性能 / IA 重构 / 交互与文案）叠加在既有 10k 行代码上，压到 5 个任务会让每个任务跨 20+ 文件且无法独立评审。这里扩到 12 个，每个任务仍然满足「≥3 个文件、可独立合并、可独立验收」。

---

## 1. 安全审计

### 1.1 方法与证据等级

- 静态：通读 `backend/src/{proxy,auth,attack,acme,tls,crypto,files,pages,cache,compress,traffic,upgrade,config,state,store,rules,rewrite,ws}.rs` 与 `backend/src/admin/*.rs`（含 `mod.rs` 的鉴权与分发）
- 动态：起本地临时实例（`rp.toml` 见 §2.2，HTTP 监听 `127.0.0.1:18000`，控制台前缀 `/_console`），用 `curl` / `python urllib` 逐条验证；mock 上游是自写的 python 回声服务，用于观察实际转发出去的头
- 只收录能落到代码行或请求响应的结论；核实没问题的关键面单列在 §1.4，同样给依据

### 1.2 发现清单

| 编号 | 级别 | 位置 | 问题 | 证据 |
| --- | --- | --- | --- | --- |
| S-01 | 高 | `attack.rs:116-126`、`attack.rs:221-231`、`proxy.rs:225` | 挑战 nonce 校验即消费：一张挑战 cookie 只能放行 1 个请求，页面第 2 个子资源就被打回 503 | 动态复现 |
| S-02 | 中 | `traffic.rs:247` | `pseudo_rand` 里 `i as u64 * 1442695040888963407` 用普通乘法，`i≥13` 溢出；debug 构建 panic，写库任务直接死亡 | 动态复现 |
| S-03 | 中 | `proxy.rs:508-518`（白名单式跳过表） | 只覆盖 `HOP_BY_HOP` + `Connection` 点名头，`X-Real-IP` / `Forwarded` 原样透传 → 上游看到伪造来源 IP | 动态复现 |
| S-04 | 中 | `proxy.rs:527-534`、`upgrade.rs:135-142` | `X-Forwarded-Proto` 取的是**上游 scheme** 而不是客户端入口 scheme | 代码级确认（动态只在「http 入口 + http 上游」下看到 `x-forwarded-proto: http`，该组合不具区分度；未搭 https 上游做对照） |
| S-05 | 中 | `acme.rs:122-128`、`acme.rs:223` | ACME 的 `directoryUrl` 任意 http(s) 地址 → 认证后 SSRF（含内网/链路本地），错误文本回显 | 动态复现 |
| S-06 | 中 | `admin/mod.rs:359-366` | `/api/system/info`、`/api/openapi.json` 挂在 `public` 路由上，未登录即返回 `dataDir` 绝对路径、`listen`/`tlsListen`/`adminListen`、完整 API schema | 动态复现 |
| S-07 | 中 | `admin/mod.rs:259-270` | 控制台 HTML 无 CSP / X-Content-Type-Options / X-Frame-Options / Referrer-Policy / HSTS，且 `/_console/` 直接命中的 index.html **没有** `Cache-Control` | 动态复现 |
| S-08 | 中 | `admin/mod.rs:113-176`（`require_auth`）+ `state.rs:149-154` + `proxy.rs:537` | 数据面既没有请求头/请求体超时，也没有上游连接/响应超时（hyper 客户端默认无 timeout）→ 慢速攻击与慢上游都能挂住连接 | 代码级 |
| S-09 | 中 | `state.rs:149-154`（HttpConnector 默认 `nodelay=false`，`hyper-util .../connect/http.rs:234`） | 出向连接未开 TCP_NODELAY，上游分两次写响应时会被 Nagle/delayed-ACK 拖 40ms（实测 42ms → 1.3ms） | 动态复现 |
| S-10 | 中 | `admin/mod.rs:137-142`、`admin/apikeys.rs:65-103` | `admin` scope 的 API Key 可以再创建新的 `admin` scope Key（可设 10 年有效期），删除原 Key 不回收派生 Key | 动态复现 |
| S-11 | 低 | `attack.rs:102-113` | 挑战 nonce 表无容量上限，且 `issue`/`verify` 每次都 `retain` 全表（O(n) 扫描）→ 挑战模式下内存与 CPU 都被请求速率线性放大 | 动态复现（RSS 82→85MB / 5s，RPS 掉 90%） |
| S-12 | 低 | `admin/mod.rs:167-169` | viewer 只读豁免用 `path.starts_with("/api/auth/")` 前缀放宽，实际放行了 `PUT/DELETE /api/auth/avatar`（只影响自己，但豁免面比意图宽） | 动态复现 |
| S-13 | 低 | `rules.rs:196-201` | `is_url` 不校验控制字符，带 `\r\n` 的 redirect target 保存期 201 通过，运行期 builder 失败 → 返回 200 空响应（无头注入，但配置静默失效） | 动态复现 |
| S-14 | 低 | `state.rs:162-164`（对照 `state.rs:166-174`） | `trafficSampleRate` 保存后不持久生效：重启回落到 `rp.toml`，而设计文档承诺「库里的值优先」 | 动态复现 |
| S-15 | 低 | `acme.rs:220-246` | ACME 账户私钥 `data/acme/account.json` 以默认权限写入（未 0600，对照 `crypto.rs:41-45` 的 keyring 有 0600） | 代码级 |
| S-16 | 低 | `acme.rs:274-297` | 挑战 token 只在成功路径清理，失败返回后 token 永久留在数据面应答表里（直到重启） | 代码级 |
| S-17 | 低 | `acme.rs:133-173` | `start_issue` 没有 `ensure_admin`（只有 `require_auth` 的写权限判定），`certs:write` 的 API Key 即可触发签发流程 | 动态复现（配合 S-05） |
| S-18 | 低 | `proxy.rs:394`、`cache.rs:68` | 缓存键 `host|path|query` 不含 site id 与监听端口：同 Host 不同 `listen_port` 的两个站点共用一份缓存 | 代码级 |
| S-19 | 低 | `compress.rs:112-153`（被 `proxy.rs:405`、`proxy.rs:343` 调用） | 缓存命中与 Pages 命中后仍按客户端 `Accept-Encoding` 重新压缩一次，命中路径的 CPU 与 RPS 不成比例 | 代码级（机制明确，本轮未单独量化） |
| S-20 | 低 | `upgrade.rs:78` | 隧道 `TcpStream::connect` 无超时，且每次握手重建 rustls `ClientConfig`（`upgrade.rs:89-96`） | 代码级 |

#### S-01 高｜挑战模式的 nonce 一次性消费

位置：`attack.rs:115-126`（`verify` 注释明确写「校验并**消费** nonce：同一张挑战 cookie 只能用一次」），入口 `attack.rs:221-231`，闸门位置 `proxy.rs:225`。

现象：浏览器流程是「GET → 503 挑战页 → JS 写 cookie → `location.reload()`」。第 1 次带 cookie 的请求通过并消耗 nonce；随后的 `app.js` / `style.css` / `favicon` / 首屏 XHR 全部因为 nonce 已被消费而重新收到 503 挑战页。

动态复现：

```
$ curl -s http://127.0.0.1:18000/echo -H 'Host: demo.local'            # 503 挑战页
$ NONCE=$(... | grep -o 'rp_challenge=[0-9a-f]*' | cut -d= -f2)
$ curl ... -H "cookie: rp_challenge=$NONCE"  → 200
$ curl ... -H "cookie: rp_challenge=$NONCE"  → 503   # 同一个 nonce 第二次必失败
```

压测侧证（§2.3）：挑战模式 100 并发只剩 2170 RPS、p99 97ms，而限速模式 21280 RPS。运营后果很直接：站长在最需要防护的时候必须把防护关掉——这是安全控制的可用性失效，不是单纯的功能缺陷。

修复方案（二选一，推荐 A）：

- A（推荐）**nonce 与 IP 绑定、窗口内可复用**：`ChallengeStore` 的 value 从 `Instant` 改为 `{ issued_at, ip }`，`verify(nonce, ip)` 只校验「未过期且 IP 一致」而不删除；单条记录的 TTL 由 600s 缩短到 120s，靠 TTL 收敛风险。若要保留一次性语义，则必须保留「一 nonce 放行一组并发请求」的能力，那就等价于 A。
- B（不推荐）保留一次性，但把挑战 cookie 的校验从「per request」改为「per session」：仍需要把 nonce 解耦出请求维度，等于回到 A。

同时修 S-11：`ChallengeStore` 加容量上限（如 `max(10000, 2 * rps)` 上限 50 万条），并用「插入时按过期时间顺带清理 + 只在容量触顶时全表 retain」替换现在每请求一次的 `retain`。

验证方法：新增 e2e `challenge_nonce_is_reusable_within_window_and_bound_to_ip`（两次带同 cookie 的请求都 200；换 IP 的请求 429/503），并补一条「挑战模式下 3 个连续子资源都 200」的断言；压测上挑战模式 RPS 不应低于限速模式的一半。

#### S-02 中｜流量落库后台任务溢出 panic

位置：`traffic.rs:244-252`，具体 `traffic.rs:247`。

```rust
let mut x = (ts as u64).wrapping_mul(6364136223846793005)
    .wrapping_add(i as u64 * 1442695040888963407);   // 这里的 `*` 没有 wrapping
```

`i` 是批次内下标，一批最多 200 条（`traffic.rs:138`）。`1442695040888963407 * 13 = 1.8755e19 > u64::MAX`，即**批次里第 14 条起就溢出**。溢出发生条件：`sample_rate < 1.0`（默认 `0.05`）。

动态复现（默认配置，采样率 0.05，只发了 40 个请求）：

```
thread 'tokio-rt-worker' panicked at src/traffic.rs:247:23: attempt to multiply with overflow
```

panic 在 writer task 内部（`traffic.rs:129-159`）→ 该 task 死亡 → `rx` 被 drop → 之后每次 `emit` 都走 `Err` 分支记 `rp_traffic_dropped_total`（`traffic.rs:90-95`）→ **流量明细与聚合从此永久不落库，直到进程重启**。

严重度说明（不夸大）：`[profile]` 未覆写（`backend/Cargo.toml` 无 `[profile.release]`），release 构建关闭溢出检查，乘法回绕不 panic，采样仍能工作。所以这是「开发/测试与任何 debug 部署必现 + release 构建带着一处隐患写法」，定级中；但修复是一行，必须本轮修掉（否则 e2e 与本地联调的流量页永远空着，任何回归都看不出来）。

修复：`(i as u64).wrapping_mul(1442695040888963407)`；顺带把两个常数提成具名常量。验证：新增单元测试 `sample_rate_below_one_does_not_panic_on_large_batches`（构造 200 条事件，断言 `pseudo_rand` 不 panic 且落在 [0,1)）。

#### S-03 中｜上游信任边界不闭合（X-Real-IP / Forwarded 可伪造）

位置：`proxy.rs:505-518`。引擎只剥掉 `HOP_BY_HOP`（`proxy.rs:24-34`）、`Connection` 点名头、`Host`、`Content-Length`，然后**重写** `X-Forwarded-For`（`proxy.rs:524-526`）、`X-Forwarded-Host`（`proxy.rs:519-521`）、`X-Forwarded-Proto`（`proxy.rs:527-534`）。但 `X-Real-IP` 与 `Forwarded` 既不在剥离表里也不被重写，直接原样带给上游。

动态复现（客户端伪造三个头，上游回声）：

```
$ curl http://127.0.0.1:18000/echo -H 'Host: demo.local' \
    -H 'X-Real-IP: 8.8.8.8' -H 'Forwarded: for=8.8.8.8' -H 'X-Forwarded-For: 8.8.8.8'
上游看到：{"x-real-ip":"8.8.8.8","forwarded":"for=8.8.8.8","x-forwarded-for":"127.0.0.1"}
```

即 nginx 生态里常见的 `X-Real-IP`（nginx 默认 `$remote_addr` 变量名、很多应用直接读它做限流/审计/白名单）可以被任意伪造；RFC 7239 的 `Forwarded` 同理。这直接抵消了 `proxy.rs:522-523` 注释里「否则上游信任该头时可以被任意伪造来源 IP」的防护意图。

修复：在 `forward` 的头处理后，与 `x-forwarded-for` 同一处补两点：`hdrs.remove("x-real-ip")` 后按 `client_ip` 重写（保持与 XFF 同一口径），并把 `forwarded` 一并剥掉（或重写为 `for=<client_ip>;proto=<入口 scheme>`）。`upgrade.rs:124-130` 的隧道握手同样处理（隧道现在连 `X-Forwarded-For` 都是原样透传的，比 HTTP 路径更松）。

验证：扩展现有 e2e `forwarding_headers_are_sanitized`（`backend/tests/api.rs:707`）——加断言 `seen["headers"]["x-real-ip"] == 客户端真实 ip`、`seen["headers"]["forwarded"]` 不存在或被重写。

#### S-04 中｜X-Forwarded-Proto 语义错位

位置：`proxy.rs:527-534`：`if url.starts_with("https")` —— `url` 这里拼的是**上游**地址（`proxy.rs:418-419`）。`upgrade.rs:135-142` 用 `site.upstream_scheme` 同理。

后果：客户端 → 明文 HTTP 入口 → HTTPS 上游时，上游收到 `X-Forwarded-Proto: https`。上游据此生成的绝对 URL、跳转与 `Secure` cookie 全部错误；反向场景（HTTPS 入口 → HTTP 上游）则是把 `https` 谎报成 `http`，上游可能拒绝设置 Secure cookie 或退回明文重定向。属于「安全相关的协议事实被错误声明」，且有 `forwarding_headers_are_sanitized` 之外的覆盖面。

修复：`forward` 增加一个 `client_scheme: &str` 参数，由调用点用 `ctx.tls_version` 是否存在（`proxy.rs:130-134` 已经算好 `scheme`）与 `st.request_is_https()` 得出；隧道侧用同一判定（`upgrade.rs:190-194` 已有同样的 scheme 计算，直接复用）。

验证：e2e 加断言：HTTP 入口 + HTTPS 上游时 `x-forwarded-proto == "http"`。

（顺带修一个语义细节：`proxy.rs:427` 传进 `forward` 的 `&host` 是 `split_host_port` 去掉端口的结果，`X-Forwarded-Host` 因此丢端口；`upgrade.rs:132-134` 保留完整 Host，两处口径不一致。建议统一用完整 Host 值，缓存键与站点匹配继续用去端口的 host。）

#### S-05 中｜ACME directoryUrl 造成认证后 SSRF

位置：`acme.rs:109-130` 的 `validate` 只做 `!url.starts_with("http")` 的拒绝（`acme.rs:125-127`），`acme.rs:213-217` 直接把用户输入的 URL 交给 ACME 客户端，`acme.rs:223` 的 `PlainHttpClient` 用 reqwest 支持明文 http。

动态复现（用 `certs:write` scope 的 API Key，不需要 admin 角色）：

```
$ curl -X POST .../_console/api/certs/acme -H "authorization: Bearer npk_...(certs:write)" \
   -d '{"domain":"demo.example.com","email":"ops@example.com","directoryUrl":"http://127.0.0.1:18099/directory"}'
→ 202；本地探针监听立刻收到：HIT /directory
→ 随后 GET 状态返回 {"state":"failed","message":"签发失败：注册 ACME 账户：error decoding response body"}
```

即任意内网地址可达（探测端口存活 / 触发内网服务副作用），并且响应错误文本被回显到签发状态里（可做半盲探测的 oracle）。`http://169.254.169.254/...` 之类的目标同理，`PlainHttpClient` 还支持明文。

修复（按性价比排序，前两条必须做）：

1. `validate` 里把 `directoryUrl` 解析成 URL 后校验 scheme ∈ {http,https}，主机解析出的所有 IP 必须落在公网（拒绝私有/环回/链路本地/组播/保留段），给用户留一个显式白名单：
   - 新增配置项 `acme_allow_private_directory: bool`（默认 false），本地 staging/内网 ACME 的用户自己打开（保持现有 staging 测试可用）；
   - 解析主机时用 `tokio::net::lookup_host` 并在**连接时**再校验一次（防 DNS rebinding），或退一步：只允许 `directoryUrl` 的 host 在配置白名单 `acme_directory_hosts` 中。
2. 把 `start_issue` 归到管理员级：加 `Extension(user)` + `ensure_admin(&user)?`（`admin/mod.rs:63-69`），并在 capabilities 里说明 `cert.acme` 需要 admin。
3. 错误文本改为固定文案 + 内部日志记录细节（`set_status` 的 message 不再透传底层错误字符串）。

验证：新增 e2e `acme_rejects_private_directory_url` —— 用小数字段的 `http://127.0.0.1` 断言 422；`acme_issues_certificate_via_http01` 的假 ACME 服务改到 `127.0.0.1` 时需同时把 `acme_allow_private_directory=true` 打开（测试内设）。

#### S-06 中｜未鉴权的运行期信息与 API schema

位置：`admin/mod.rs:359-366` 的 `public` router 同时挂了 `/health`、`/api/health`、`/api/auth/login`、`/api/auth/session`、`/api/openapi.json`、`/api/system/info`。前三个是探活与登录流程所必需（合理）；后两个不是。

动态复现（未带任何凭证）：

```
$ curl http://127.0.0.1:18000/_console/api/system/info
{"version":"neo-2.0.0-a16","versionCode":216,"listen":"127.0.0.1:18000","tlsListen":"","adminListen":"","dataDir":"/tmp/rp-arch/data","uptimeSecs":7}
$ curl -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:18000/_console/api/openapi.json
200 35989
```

`docs/security.md` 里写着「外部也拿不到 `/api/system/info` 这类运行信息」，与实现不符；实现是正确的边界（根路径 `/api/*` 确实落到数据面，已复现 `/api/openapi.json` 拿到的是上游的 `hello from upstream`），只是「控制台前缀下」这一类接口没有收紧。

说明：这不是书写疏漏——`backend/tests/api.rs:1837-1853` 的 `system_info_reports_runtime_paths` 就是**不带 token** 断言的，属于有意为之。因此修复要同时改测试。定级中：泄露项本身不含凭据，但 `dataDir` 绝对路径 + 三个监听地址对「把控制台暴露到公网」的实例是标准的侦察输入，且 OpenAPI 文档把全部路由、字段、scope 语义一次性交付给攻击者。

修复：`/api/system/info` 与 `/api/openapi.json` 从 `public` 移到 `protected`；前端两处调用点（`frontend/src/layouts/DefaultLayout.vue:74`、`frontend/src/views/SettingsView.vue:54`）都在登录之后，不受影响。`/api/health`、`/_console/health` 保持公开（探活用）。同步更新 e2e：`system_info_reports_runtime_paths` 先登录再请求，并新增一条「未登录 401」的断言。

#### S-07 中｜控制台缺安全响应头，且 SPA 壳可能被缓存

位置：`admin/mod.rs:232-274` 的 `serve_console_file` 只设置 `Content-Type` 与（仅在落入 SPA 兜底分支时）`Cache-Control: no-cache`（`admin/mod.rs:266-269`）。

动态复现（把 `web/index.html` 与 `web/assets/app.css` 放进临时实例后）：

```
$ curl -i http://127.0.0.1:18000/_console/
HTTP/1.1 200 OK
content-type: text/html; charset=utf-8
content-length: 49
（没有 CSP / X-Content-Type-Options / X-Frame-Options / Referrer-Policy，也没有 Cache-Control）

$ curl -i http://127.0.0.1:18000/_console/assets/app.css
（只有 content-type 与 content-length，hashed 静态资源没有 immutable 缓存头）
```

两点叠加的后果：

1. 控制台是全系统最高价值的目标（能改站点、能读证据层里的完整请求/响应）。没有 `Content-Security-Policy` + 没有 `X-Frame-Options`（或 `frame-ancestors`）意味着：一旦出现任何 HTML 注入点（本轮全仓复查无 `v-html`/`innerHTML`，见 §1.4），或者攻击者能让用户从第三方页面 frame 控制台做点击劫持，就没有第二道防线。`X-Content-Type-Options: nosniff` 的缺失还会放大「上传文件被当 HTML 渲染」这类问题（`files.rs` 的 mime 表里有 `text/html`）。
2. `/_console/` 直接命中 index.html 时走的是 `rel="index.html"` 分支（`admin/mod.rs:244-258`），`spa=false`，于是 `no-cache` 那行不会执行；浏览器对无缓存头的 HTML 会做启发式缓存，升级后用户可能长时间拿到旧壳子（引用已删掉的 chunk 名字 → 白屏）。PRD §8.2 的风险 2 里担心的是「文案改完看不到」，根因就在这里。

修复：抽一个 `console_headers()` 常量表，对所有控制台静态响应统一附加：

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=()
（HTTPS 入口时再加 Strict-Transport-Security: max-age=31536000; includeSubDomains）
```

缓存策略：`index.html`（含任何 SPA 兜底命中）一律 `Cache-Control: no-cache`；`assets/*`（带 hash 的产物）给 `Cache-Control: public, max-age=31536000, immutable`。

验证：新增 e2e `console_static_responses_carry_security_headers`（断言 5 个头存在 + `index.html` 有 `no-cache`）；前端 `pnpm build` 后人工在浏览器检查 Console 无 CSP 报错（`style-src 'unsafe-inline'` 是为 Naive UI 的内联样式保留的，如果实测可去掉就收紧到 `'self'`）。

#### S-08 中｜无超时、无连接预算

位置：`state.rs:149-154` 构造 hyper 客户端时只给了 `TokioExecutor`，没有 connect timeout、read timeout、也没有请求级超时；`proxy.rs:537` 的 `st.http.request(req)` 直接 await。服务端侧（`main.rs:158-166` 的 `axum::serve`、`main.rs:63-95` 的 TLS 监听）同样没有 header 读取超时与请求体超时。

影响：

- 慢速攻击：`axum::serve` 用 hyper 默认配置，`header_read_timeout` 未设置 → 每个连接可无限期挂着只发半个请求头；无可用的并发连接上限。这是 On-Call 逻辑里最容易被扫描器顺手打挂的一条（不需要带宽）。
- 慢上游：一个卡住的上游连接会一直占住处理该请求的任务与 socket，直到客户端断开；`confirm` 到 `proxy.rs:452` 的 502 只在连接失败时产生，读超时永远不会触发。
- 连接耗尽：`upgrade.rs:78` 的隧道连接同理（无 timeout），且隧道不设并发上限。

修复（本轮只做高收益低风险的三件）：

1. 出向客户端加超时：`Client::builder(TokioExecutor::new()).pool_idle_timeout(...)` 之外，用 `hyper_util` 的 `set_nodelay`（顺带修 S-09）并给 `st.http.request(req)` 包一层 `tokio::time::timeout(st.rt().upstream_timeout, ...)`，新增运行期参数 `upstreamTimeoutMs`（默认 15000）。
2. 入站加 `header_read_timeout`：把 `axum::serve` 换成 `hyper_util::server::conn::auto::Builder`（`main.rs:63-95` 的 TLS 路径已经在用这个 Builder），设置 `.http1().header_read_timeout(Duration::from_secs(10))`，并在数据面前加一个全局并发信号量（默认 1024，也做运行期参数）。
3. 隧道 `TcpStream::connect` 用 `tokio::time::timeout`（5s）包起来。

注意：改入站连接方式会动 `main.rs` 的装配，属于本轮风险最高的改动之一（见 §6 回滚）。建议作为独立提交，并保留「先只做出向超时」的降级路径。

验证：新增 e2e `slow_header_connection_is_timed_out`（用裸 TCP 发 `GET / HTTP/1.1\r\nHost: x\r\n` 且不补结尾换行，断言 10s 内连接被关闭）；慢上游用一个 sleep 的 upstream 断言 502 + `upstreamTimeoutMs` 生效。

#### S-09 中｜出向连接未开 TCP_NODELAY（实测 42ms 延迟）

位置：`state.rs:149-154`。`hyper_rustls::HttpsConnectorBuilder` 包装的 `HttpConnector` 默认 `nodelay: false`（证据：`~/.cargo/registry/.../hyper-util-0.1.22/src/client/legacy/connect/http.rs:234`，`set_nodelay` 在 `:308-313`）。

实测（本地 mock 上游分两次写响应头与响应体）：

```
上游未关 Nagle：  curl -w '%{time_total}' → 42.4ms / 42.6ms
上游关 Nagle（disable_nagle_algorithm=True）：1105µs ~ 1300µs
直连上游（客户端侧关 Nagle）：0.7ms
```

归因很重要，别记错账：这条延迟是「上游的 Nagle」与「本机 delayed ACK」的相互作用，关掉上游 Nagle 就消失（上面第二行），所以**不是 rp 的 bug**，而是 rp 无法控制的对端属性。但 rp 自己的出向 socket 也没有 `set_nodelay(true)`，这会影响「请求体分多段写」的场景（chunked 上传）与隧道首帧补发（`upgrade.rs:236-239` 的 `write_all`）。`upgrade.rs:79` 对隧道 socket 显式 `set_nodelay(true)` 是对的，HTTP 客户端这边漏了。

修复：`.set_nodelay(true)` 加到 `HttpConnector` 上（先 `let mut http_conn = HttpConnector::new(); http_conn.set_nodelay(true);` 再喂给 `HttpsConnectorBuilder`）。验证：同 §2 的复测命令，观察「上游未关 Nagle」的场景从 42ms 回到 ~2ms。

#### S-10 中｜API Key 可自我复制（权限不随删除回收）

位置：`admin/mod.rs:137-142`（`admin` scope → role 视为 `admin`）→ `admin/apikeys.rs:70` 的 `ensure_admin` 通过 → `admin/apikeys.rs:65-103` 可再建 Key。

动态复现：

```
admin 会话建 scout(admin) → 用 scout 再建 shadow(admin, expiresInDays=3650) → 201，返回 npk_c134... 
```

风险模型：一把泄露的 `admin` scope Key 可以在被运维发现并删除后继续保有访问（因为派生 Key 与原 Key 无关联、无法追溯）。同时 `apikeys:write` 这个 scope 是无效的（role 判成 viewer，`ensure_admin` 直接 403），`apikeys.rs:21-23` 的 `RESOURCES` 把 `apikeys` 列进合法 scope，形成了「能配但不生效」的陷阱 —— 这与 PRD §4-P0 里反复强调的「不出现『配了没生效』」是同一类问题。

修复（两条都做，改动很小）：

1. `apikeys::create` 增加约束：**不允许用 API Key 身份创建 API Key**（`user.id == 0` 即 `username` 以 `key:` 开头时直接 403，错误码 `api_key_cannot_create_api_key`）。这样派生链只有人类会话能建立，删除原 Key 就是真删除。
2. 顺带把 `apikeys` 从 `RESOURCES` 里去掉，或为它补上真正的语义（允许 `apikeys:read` 列出 Key 元数据但禁止写）。倾向后者：删掉 `apikeys:write`，保留 `apikeys:read`。

验证：e2e 加 `api_key_cannot_mint_api_key`（用 admin scope Key 调 `POST /api/api-keys` 断言 403，用 admin 会话断言 201）。

#### S-11 低｜挑战 nonce 无上限 + 每请求全表扫

位置：`attack.rs:101-127`。`issue_at` 每次插入前 `retain` 全表，`verify_at` 每次校验前再 `retain` 全表 —— 每个请求 O(n)，n 为最近 10 分钟签发的 nonce 数。

动态复现（§2.3 挑战模式）：100 并发 5 秒 → 4762 个请求，全部 503，RSS 从 83.2MB 涨到 85.1MB，p50 从 1ms 涨到 45ms。外推：持续 10 分钟、2k RPS 的洪泛会在表里堆 ~120 万条（每条约 100-150 字节含 HashMap 开销）→ 150MB 级内存增长 + O(n²) 扫描，进程会被自己的防护拖垮。

修复：随 S-01 一起做（容量上限 + 只在触顶时清理 + 用 `BTreeMap<Instant, Vec<nonce>>` 或分桶做 O(1) 过期）。验证：单元测试 `challenge_store_is_bounded`（插入 max+1 条后 `len() <= max`）。

#### S-12 低｜viewer 豁免用前缀放宽

位置：`admin/mod.rs:167-169`：`read_only_ok = GET || HEAD || path.starts_with("/api/auth/")`。

动态复现：viewer 登录后 `POST /api/sites` → 403、`POST /api/cache/clear` → 403、`POST /api/traffic/1/replay` → 403（都正确），但 `PUT /api/auth/avatar` → 204。

目前 `/api/auth/*` 下只有 `logout` / `password` / `avatar`（`admin/mod.rs:290-296`），三个都是「改自己的东西」，所以**没有实际越权**（归入 §1.4 的「已核查」）。但豁免形态是脆的：以后只要有人往 `/api/auth/` 下加一个管理员语义的写接口，viewer 就自动拿到了。建议改成显式白名单 `matches!(path, "/api/auth/password" | "/api/auth/logout" | "/api/auth/avatar")`。

#### S-13 低｜redirect target 的控制字符校验缺失

位置：`rules.rs:196-201`（`is_url` 只看 `scheme://` 与 rest 非空），运行期在 `proxy.rs:302-306`。

动态复现：`target = "http://x\r\nX-Injected: 1"`，`POST /api/rules` → 201；请求 `/crlf` → `HTTP/1.1 200 OK` + `content-length: 0`，**没有** `X-Injected`（好：`HeaderValue` 拒绝控制字符，没有头注入），但本该 302 的规则变成静默 200 空响应（坏：用户以为配了跳转，没有任何报错）。

修复：`is_url` 里加 `!target.chars().any(|c| c.is_control() || c.is_whitespace())`，并在 `mock`/`redirect` 的 target 上一并做；运行期 `Response::builder()` 失败时不要静默返回 200，改为 `text_response(StatusCode::INTERNAL_SERVER_ERROR, "redirect_target_invalid")` 并记 trace note。验证：单元测试 `is_url_rejects_control_chars`。

#### S-14 低｜trafficSampleRate 保存后不持久

位置：`state.rs:162-164` 用 `cfg.traffic_sample_rate` 初始化，而「库里的值优先」只对 `consolePath`（`state.rs:166-174`）与 `runtime_cfg`（`state.rs:157-160`）实现了。`admin/system.rs:209-211` 把这个值写进 `settings` 的 `all` JSON，但启动时没人读它。

动态复现：`PUT /api/settings {"trafficSampleRate":0.25}` → 返回 0.25；重启（`rp.toml` 里是 0.05）→ `GET /api/settings` 返回 **0.05**。

影响：站长把采样率从 0.05 调到 1.0 想看全量证据，重启后静默回落，页面上显示的是 `rp.toml` 的值——属于「保存成功但不生效」，与 `docs/architecture.md` 的承诺矛盾。修复有二选一：读设置时回落（`state.rs:162` 改为先读库再回落 `cfg`），或把这个键纳入 `runtime_cfg` 表（更整齐，推荐）。

#### S-15 低｜ACME account.json 权限

`acme.rs:244` 的 `tokio::fs::write(&cred_path, ...)` 用默认 umask 落盘（一般 0644），没有 `0600`。同一台机器上的其它用户可读走 ACME 账户私钥（可对同账户下已签证书做吊销之外的操作、并可能重签）。对照 `crypto.rs:41-45` 对 keyring 做了 0600。修复：写完后 `set_permissions(0o600)`，并在 README/`docs/security.md` 里把 `data/acme/` 一并划入「备份与权限必须保护」的清单。

#### S-16 低｜ACME 挑战 token 失败不清理

`acme.rs:274-297`：token 只有在 `issue` 走完全程后才移除；中间任何 `?` 提前返回（如 `poll_ready` 失败）都会让 `$.well-known/acme-challenge/<token>` 一直被数据面应答，直到进程重启（`acme_challenges` 是内存表）。虽然 key_authorization 本身是公开信息，但「失败的令牌一直可应答」在多域名运营的场景里是误导性的状态。修复：把清理改成守卫（`struct Cleanup` 的 Drop 或 `scopeguard` 风格的 `defer`），保证任何路径都清理。

#### S-17 低｜ACME 缺少 admin 级校验

`acme.rs:133` 的 `start_issue` 只依赖 `require_auth`（POST → 需要 `certs:write` 或 `admin` scope），没有 `ensure_admin`。对照 `admin/apikeys.rs:70`、`admin/users.rs:52` 都用 `ensure_admin` 兜管理员语义。这会放大 S-05（`certs:write` 就能打 SSRF）。修复同 S-05 第 2 条。

#### S-18 低｜缓存键跨站点/跨端口共享

`proxy.rs:394`：`format!("{host}|{eff_path}|{query}")`。`host` 来自 `split_host_port`（`proxy.rs:37-45`，端口已被剥离）。`SiteTable::find_host` 允许 `listen_port` 存在（`state.rs:62-65`），所以存在「同一 Host、不同 `listen_port` 的两个站点」这种合法配置 —— 两者会命中同一个缓存键，互相拿到对方的响应；`site.cache_enabled` 只决定要不要查/写，不决定键空间（`proxy.rs:395-412`）。同理，Page 命中不走缓存（`proxy.rs:329-349` 直接返回），所以只有站点维度有这个风险。

修复：缓存键改为 `format!("{}|{}|{}|{}", site.id, host, eff_path, query)`（site id 已经在 `proxy.rs:352-359` 之后必然可得）。验证：e2e 加 `cache_is_scoped_per_site`（两个 listen_port 不同的站点，同路径不同内容，断言不串）。

#### S-19 低｜缓存命中仍每请求重新压缩

`proxy.rs:405`（命中路径）与 `proxy.rs:343`（Pages 路径）在出站前都调 `compress::maybe_compress`；而缓存里存的是**未压缩原文**（`proxy.rs:604-621`，且 `!headers.contains_key(CONTENT_ENCODING)` 才缓存）。于是：缓存命中率越高，brotli(gzip) 的 CPU 占比越高，命中路径的收益被压缩成本吃掉。我的压测客户端（`reqwest` 编译未带 gzip/brotli 特性，`backend/Cargo.toml:54`）不发送 `Accept-Encoding`，所以 §2.3 的数字是**未压缩**口径（`rp_compressed_total` 全程为 0 可作交叉验证）；真实浏览器访问时命中路径会更贵。

修复（本轮做到「不做重复劳动」即可）：在 `CacheEntry` 里缓存压缩结果 —— `variants` 之外加一个 `compressed: HashMap<&'static str, Bytes>`，`maybe_compress` 命中时取用；或更简单：`x-compressed` 结果按 (entry, encoding) memo 一层 LRU。不给数字，只给出可验证的验收：`rp_compressed_total` 与 `rp_cache_hits_total` 的比值在同一 URL 上不随命中次数增长（缓存压缩后第二次起不再重压）。

#### S-20 低｜隧道无连接超时、每次握手重建 TLS 配置

`upgrade.rs:78` 的 `TcpStream::connect` 无超时；`upgrade.rs:89-96` 每次握手都新建 `rustls::ClientConfig` + 重新拷 `webpki_roots`（约 150 个根证书）—— 高频 WebSocket 建连时这是纯浪费。修复：超时见 S-08；TLS 配置抽成 `OnceLock<Arc<ClientConfig>>`（在 `state.rs` 里建一次）。

### 1.3 修复顺序（安全线内部，按收益/风险比）

1. S-01 + S-11（挑战闸门可用性 + 内存）—— 同一处代码，一次改完，配 §2 的压测复测
2. S-02（一行，必须修）
3. S-03 / S-04（同一函数 `forward`，一次改完；隧道同口径）
4. S-05 + S-17（ACME 收紧）
5. S-06 / S-07（暴露面与响应头，改动小、回归面小）
6. S-08 / S-09（超时与交付延迟；入站部分风险较高，独立提交）
7. 其余低危按需

### 1.4 已核查无问题（含依据）

| 面 | 结论与依据 |
| --- | --- |
| SQL 注入 | `store.rs` 所有 `format!` 只拼接列常量（`SITE_COLS`/`RULE_COLS`/`BAN_COLS`/`PAGE_COLS`/`API_KEY_COLS`，如 `store.rs:44,165,310,883,1258`），值一律走 `?` 绑定；搜索用 `LIKE` 但值也是绑定参数（`store.rs:667-673`）。无字符串拼接注入面 |
| ReDoS | `rules.rs` 不含正则：条件匹配是字符串前缀/包含比较（`rules.rs:94-190` 的 `validate_conditions` 只校验形状）。无回溯爆炸面 |
| 请求走私 / CL-TE | `proxy.rs:508-518` 同时剥 `Content-Length` 与 `Transfer-Encoding`，请求体由 hyper 按 `Body` 重新分帧；响应侧 `HOP_BY_HOP` 一并剥离（`proxy.rs:542-547`）。无 CL/TE 不一致面 |
| 响应头 / CRLF 注入 | 头名与头值都是 `http` crate 的类型化对象；改写步骤对头名做 RFC 7230 token 校验并禁改逐跳/框架自管头（`rewrite.rs:54-73,173-198`）；实测带 CRLF 的 target 也无法注入（S-13，代价是静默 200） |
| CSRF | cookie 为 `SameSite=Lax` + `HttpOnly`（`admin/mod.rs:178-184`）；写接口全是 JSON（实测 `Content-Type: text/plain` 的跨站表单 POST → **415**，`Json` 提取器拒绝）；无 CORS 响应头（实测带 `Origin` 无 `Access-Control-*`）；无任何 GET 改状态的路由 |
| viewer 越权写 | 实测 `POST /api/sites`、`POST /api/cache/clear`、`POST /api/traffic/1/replay` 全 403；仅 `/api/auth/*` 下自身操作可写（S-12 是硬化建议，非越权） |
| 控制台路径穿越 | `serve_console_file` 逐段校验（`admin/mod.rs:245-247`），实测 `/_console/%2e%2e%2f%2e%2e%2fetc%2fpasswd` 只回落到 index.html；`consolePath` 的字符集被 `config.rs:237-249` 限制为 `[A-Za-z0-9-_.~]` 且禁 `.`/`..`/空段，因此 `Redirect::to`（`admin/mod.rs:194-196`）没有头注入面 |
| 文件与路径 | `files::safe_rel`（`files.rs:32-60`）逐段拒 `..`/`.`/绝对路径/反斜杠/NUL/控制字符；上传用 `create_new` + `O_NOFOLLOW`（`files.rs:146-152`）；下载同时查 `symlink_metadata` 再 `O_NOFOLLOW`（`files.rs:166-181`）；Pages 的 `candidate` 先百分号解码再复用同一守卫（`pages.rs:48-71`），只解码一次（实测 `/a%20b.txt` 正常，`%2e%2e` 无法二次绕过）；上传上限实测有效（3MB → 201，10MiB 门槛来自 `admin/files.rs:80-85`，未受 axum 默认 2MB 限制影响） |
| 私钥回显 | `Cert` 结构（`models.rs:113-121`）无 `key_pem` 字段；`key_pem` 只在入参 `CertUpload`（`models.rs:123-130`）；库里以 `enc:v1:` AES-256-GCM 存（`crypto.rs:58-78`），keyring 0600（`crypto.rs:41-45`） |
| 证据层 XSS | 全仓 `v-html` / `innerHTML` 只出现在测试文件的 `document.body.innerHTML = ''` 清理代码里；证据层渲染（`components/traffic/RequestList.vue`、`views/TrafficView.vue` 详情抽屉）走文本插值，Vue 默认转义。缺 CSP 是 S-07，不是注入点 |
| 挑战页 XSS | 页面里的 nonce 是服务端 `rand::random::<u128>()` 的 hex（`attack.rs:107`），插值位置固定（`attack.rs:256`）；无用户输入拼接 |
| 封禁闸门绕过 | `BanTable` 是权威判定（内核 nft 只做加速，`state.rs:292-294`），环回豁免由运行期参数控制（`proxy.rs:201-202`）；XFF 只在可信反代后才被采信（`state.rs:395-409`），实测伪造 `X-Forwarded-For: 8.8.8.8` 时引擎记的仍是 `127.0.0.1` |
| 日志注入 | 流量字段按结构化 JSON 落库（`traffic.rs:219-231`），`tracing::warn!` 的参数带变量名、不含换行的多行拼接；未发现把用户输入拼进日志格式串的地方 |
| 管理面暴露 | `admin_listen` 只允许环回，非环回直接拒绝启动（`main.rs:187-193`、`config.rs:170-181`）；对外端口根路径不挂管理面，实测 `/api/openapi.json` 拿到的是站点上游内容而不是管理面文档（issue #22 的硬约束成立） |

---

## 2. 压测方案与基线

### 2.1 压测矩阵

| 场景 | 配置 | 目的 | 并发梯度 |
| --- | --- | --- | --- |
| P 代理回源 | 站点 → mock 上游（`127.0.0.1:18083`），缓存关 | 回源链路的 RPS 上限与尾延迟拐点 | 10 / 50 / 100 / 200 |
| C 缓存命中 | 同一站点开缓存（TTL 60），请求 4.5KB 文本 `/mid`，先预热 1 次 | 缓存命中相对回源的收益 | 10 / 50 / 100 / 200 |
| S 静态 Pages | 该 Host 绑定 Page（`dir=demosite`，4.9KB index.html） | 静态文件路径的相对位置 | 10 / 100 |
| E 规则拦截 | 该站点挂一条 `block` 规则（`matchPath=/`） | 短路径短路的上限（基线参照） | 10 / 100 |
| U1 限速模式 | `runtime.underAttack=ratelimit, rps=200` | 闸门在限速档的可承载性 | 10 / 100 |
| U2 挑战模式 | `runtime.underAttack=challenge` | 闸门在挑战档的可承载性 + nonce 表成本 | 10 / 100 |
| R 规则规模 | 0 / 200 / 500 条不命中的全局规则，跑 P 场景 | 规则数量对延迟的曲线 | 100 |

指标：总请求、错误数（连接/超时级）、RPS、P50/P95/P99、状态码分布、rp 进程 CPU%（用 `/proc/<pid>/stat` 差分，进程级可超过 100%）、RSS。每档 5 秒。

### 2.2 实例配置（`/tmp/rp-arch/rp.toml`）

```toml
listen = "127.0.0.1:18000"
tls_listen = ""            # 不开 TLS 监听（本轮压测不涉及握手）
admin_listen = ""          # 管理面只走控制台前缀
data_dir = "/tmp/rp-arch/data"
web_dir = "/tmp/rp-arch/web"
console_path = "/_console"
admin_password = "arch-pass-123456"
log_level = "info"
traffic_sample_rate = 1.0  # 第一轮；第二轮改 0.05（仓库默认值）
cache_max_entries = 512
cache_max_body_bytes = 524288
compression_enabled = true
compression_min_bytes = 1024
```

机器：5 vCPU / 8GB；被测进程为 `backend/target/debug/rp`（**调试构建**，未优化），压测器 `backend/target/debug/storm`（同样 debug）。所以绝对 RPS 不可当生产容量，只用于「同机同构建下的相对比较与定位」。

mock 上游：自写 python `ThreadingHTTPServer`（`/` 返回 22B、`/mid` 返回 4.5KB、`/echo` 回显请求头）。第一版上游按默认 `BaseHTTPRequestHandler`（Nagle 开）跑，测出 42ms 的中位延迟，换成 `disable_nagle_algorithm = True` 后消失 —— 这是上游属性，归因见 S-09，不影响下面的基线数字。

### 2.3 原始结果（每档 5 秒）

```
P-回源无缓存   c=10   reqs=24549 err=0 rps=4910  p50=1  p95=3  p99=4  max=9     cpu%=200 rssMB=81.2
P-回源无缓存   c=50   reqs=32335 err=0 rps=6467  p50=6  p95=16 p99=23 max=48    cpu%=220 rssMB=81.2
P-回源无缓存   c=100  reqs=33949 err=0 rps=6790  p50=12 p95=31 p99=43 max=85    cpu%=220 rssMB=81.2
P-回源无缓存   c=200  reqs=31689 err=0 rps=6338  p50=26 p95=65 p99=93 max=3152  cpu%=210 rssMB=82.3

C-缓存命中     c=10   reqs=65857 err=0 rps=13171 p50=0  p95=1  p99=1  max=5     cpu%=190 rssMB=82.3
C-缓存命中     c=50   reqs=94449 err=0 rps=18890 p50=2  p95=4  p99=16 max=23    cpu%=200 rssMB=82.3
C-缓存命中     c=100  reqs=96919 err=0 rps=19384 p50=4  p95=15 p99=21 max=30    cpu%=200 rssMB=82.3
C-缓存命中     c=200  reqs=96074 err=0 rps=19215 p50=8  p95=24 p99=30 max=41    cpu%=200 rssMB=82.3

S-Pages静态    c=10   reqs=61670 err=0 rps=12334 p50=0  p95=1  p99=1  max=7     cpu%=210 rssMB=82.3
S-Pages静态    c=100  reqs=74238 err=0 rps=14848 p50=5  p95=18 p99=23 max=31    cpu%=220 rssMB=82.3

E-规则拦截     c=10   reqs=60900  err=0 rps=12180 p50=0  p95=1  p99=1  max=6    cpu%=180 rssMB=82.3   403:60900
E-规则拦截     c=100  reqs=111297 err=0 rps=22259 p50=3  p95=8  p99=20 max=27   cpu%=190 rssMB=82.3   403:111297

U1-限速模式    c=10   reqs=78768  err=0 rps=15754 p50=0  p95=1  p99=1  max=5    cpu%=170 rssMB=82.3   429:77168 403:1600
U1-限速模式    c=100  reqs=106398 err=0 rps=21280 p50=3  p95=9  p99=20 max=39   cpu%=170 rssMB=82.3   429:105378 403:1020

U2-挑战模式    c=10   reqs=23460  err=0 rps=4692  p50=1  p95=4  p99=5  max=9    cpu%=170 rssMB=83.2   503:23460
U2-挑战模式    c=100  reqs=10848  err=0 rps=2170  p50=45 p95=79 p99=97 max=141  cpu%=130 rssMB=85.1   503:10848

R-规则规模（P 场景 c=100）
   0 条规则   rps=6310  p50=12 p95=32 p99=47  cpu%=200   （第二轮采样率 0.05 的复测）
   200 条规则 rps=4021  p50=23 p95=39 p99=45  cpu%=260
   500 条规则 rps=3350  p50=28 p95=46 p99=53  cpu%=280

采样率对照（c=100，5s）
   sample=1.0  P: rps=6790  |  C: rps=19384
   sample=0.05 P: rps=6310  |  C: rps=19486   （差异在噪声内 → 落库链路不是 RPS 瓶颈）

落库链路（sample=1.0，累计约 10 分钟测试）
   rp_requests_total        = 1_173_207
   rp_traffic_dropped_total = 1_157_418   → 丢弃率 98.7%
   rp.log 中 "流量事件被丢弃" 告警 1158 条（每 1000 条打一条）
   sqlx 慢语句：DELETE FROM traffic_agg 耗时 1.75s / 2.88s（阈值 1s）
   data/routerplus.db 10 分钟长到 7.4MB
```

### 2.4 结论（瓶颈在哪）

1. **RPS 上限由数据面每请求 CPU 决定，不是 IO 也不是数据库。** 100 并发时 CPU 稳定在 200~220%（2 核/5 核），RPS 到 6.5~6.8k 就不再涨，200 并发还略降到 6.3k 且尾延迟出现 3.1s 的长停顿（`max=3152`）。这是典型的「CPU 饱和 + 偶发抢占」。注意：被测是 debug 构建，同一份代码在 release 下的每请求 CPU 会低一个量级，所以这些绝对值只能当相对基线。
2. **缓存命中相对回源 +2.9 倍（19.4k vs 6.8k）**，但两者都在 CPU 200% 附近 —— 说明命中路径的 CPU 并没有降到「纯内存拷贝」该有的水平。命中路径仍然做：`finish()` 里的两段 JSON 构造 + 头快照（`proxy.rs:723`、`proxy.rs:812-836`）+ 一个事件结构（含 8 个 String）+ 一次 `emit`（`proxy.rs:755-783`）。这是下一步优化最大的空间（见 §2.5 第 1 条）。
3. **静态 Pages（14.8k）低于缓存命中（19.4k）**，与「每请求读整个文件」一致：`pages.rs:131-139` 一次 `read_to_end`，4.9KB，另外每个请求要过 3~4 次 `symlink_metadata`（`files.rs:63-76` 的逐段检查 + `files.rs:168`）。没有 Range、没有条件请求、没有 ETag/Last-Modified 协商（`pages.rs:107-127` 只给了 `Cache-Control: public, max-age=0, must-revalidate`），所以浏览器的重复访问也会每次走全量。
4. **规则匹配是线性扫描，规模效应显著**：0→200 条掉 36% RPS，200→500 条再掉 17%，合计 47%；CPU 从 200% 升到 280%。500 条规则对「一个站长攒了一年规则」是很正常的量级，所以这条必须在立项里说清楚（优化见 §2.5 第 2 条）。
5. **挑战模式是全场最差档（2.1k RPS，比限速模式低 90%，p99 97ms）**，与 S-01/S-11 的代码判断完全吻合：每请求全表 `retain` + 生成 919 字节的 HTML 页。RSS 5 秒涨 1.9MB，按这个速率 10 分钟会到 200MB 级（估算，未实测到 OOM）。
6. **落库链路在 sample=1.0 时彻底不可用（98.7% 丢弃）**，且 `traffic_agg` 的维护删除会被拖到 2.8s。这条链路的设计（每事件一条 SQL，`traffic.rs:171-186`）决定了它只能服务采样后的低速率；一旦把采样率调到 1.0 就会反噬。建议在 UI 上把采样率的语义说清楚，或者把聚合改成批量 upsert（`INSERT ... ON CONFLICT DO UPDATE` 一次 200 行）。
7. **没有观察到「空队列导致数据面变慢」**：`emit` 用 `try_send`（`traffic.rs:90`），队列满即丢。这是对的设计（不拖慢请求），代价是数据丢失要能被运维看见 —— 目前只在 `/metrics` 里（`rp_traffic_dropped_total`），建议在流量页顶部把「最近 N 分钟有 X% 事件被丢弃」显式展示。

### 2.5 性能风险点（按证据排序）与优化建议

| 序 | 风险 | 证据 | 建议（本轮做的标「本轮」） |
| --- | --- | --- | --- |
| 1 | 每请求构造完整证据对象（8 个 String + 2 次 `serde_json::to_string`），但明细只有 5% 概率落库 | `proxy.rs:723-783`、`traffic.rs:163-241`；命中路径 CPU 未下降（§2.4 第 2 条） | **本轮**：`finish()` 里按「是否需要明细」延迟构造——先把 `resp_headers`/`detail` 的构造包进 `if will_sample(...)`（用与 writer 同一个 `pseudo_rand` 判定，把采样决策提前到数据面）；不采样时只发轻量事件 |
| 2 | 规则匹配 O(n) 线性扫描 | §2.3 R 场景：500 条 → -47% RPS；`rules.rs:393-430` 编译为 Vec、`rules.rs:440+` 逐条匹配 | 本轮只做低风险的：**按 `match_method` + `match_path` 首段建索引**（规则已要求 `matchPath` 以 `/` 开头，`rules.rs:31-37`），命中不了的桶直接跳过。不改语义、不改数据结构对外形态 |
| 3 | 落库每事件一条 SQL | `traffic.rs:171-186`（聚合循环里逐个 `add_traffic_agg`）；98.7% 丢弃；`DELETE FROM traffic_agg` 2.8s | **本轮**：聚合改成「先在内存 HashMap 里按 (minute, site, class) 合并，再逐组 upsert」，把 200 次写压到 ≤3 次；维护任务的 `DELETE` 限流成每次最多删 N 行 |
| 4 | 挑战闸门 O(n) 全表扫 + 无上限 | `attack.rs:101-127`；挑战模式 2.1k RPS | **本轮**（与 S-01 同一处） |
| 5 | 缓存命中重复压缩 | `compress.rs:112-153` + `proxy.rs:405`（S-19） | **本轮**：`CacheEntry` 内 memo 压缩结果 |
| 6 | Pages 无 Range/条件请求，每请求整文件读入内存 + 多次 `symlink_metadata` | `pages.rs:107-139`、`files.rs:63-76` | **本轮**（小改）：给 `Cache-Control` 加 `ETag`（size+mtime 派生）+ `If-None-Match` → 304；`resolve` 的逐段检查可以合并为「只在最终路径做一次 `symlink_metadata` + 对父目录做一次」（不能省 `O_NOFOLLOW`） |
| 7 | 事件队列无背压且容量 4096 | `main.rs:126`、`traffic.rs:90` | 保持现状（设计正确），只把丢弃计数搬到 UI（见 §2.4 第 7 条） |
| 8 | 隧道每次握手重建 TLS ClientConfig | `upgrade.rs:89-96` | 本轮：`OnceLock` 缓存 |
| 9 | 出向连接未开 nodelay | S-09 | 本轮（一行） |
| 10 | 内存表增长未观测（token 桶 / 登录限速 / geo 缓存） | `attack.rs:165-169`（每 256 个桶扫一次）、`traffic.rs:275-283`（10 分钟一次） | 观察项，不改 |

### 2.6 复现命令

```bash
# 起实例（数据全在 /tmp）
mkdir -p /tmp/rp-arch/{data,files,web} && cp rp.toml /tmp/rp-arch/
python3 /tmp/rp-arch/upstream3.py                       # mock 上游（nodelay 开）
backend/target/debug/rp serve --config /tmp/rp-arch/rp.toml

# 压测（端点：/ 回源、/mid 缓存、/ 规则拦截、Pages…）
backend/target/debug/storm --url http://127.0.0.1:18000/ --conns 100 --secs 5 --timeout 5

# CPU / RSS（注意：pgrep -f "rp serve" 会先匹配到外层 shell，要用 -x rp）
PID=$(pgrep -x rp); awk '{print $14+$15}' /proc/$PID/stat
```

采集脚本 `/tmp/rp-arch/run.sh`（读 `/proc/<pid>/stat` 差分算 CPU%、`VmRSS` 算内存、从 storm 输出抓分位）。脚本与全部原始输出保留在 `/tmp/rp-arch`，不进仓库。

---

## 3. 前端技术方案

### 3.1 信息架构与路由改造

对照 PRD §3.3，落地方案如下（`frontend/src/router/index.ts` 现有 40 行 + 守卫 9 行，改动后仍在 80 行内）。

全局导航（`layouts/nav.ts:31-50` → 三组 9 项）：

| 分组 | 项 | route name | 路径 | 变更 |
| --- | --- | --- | --- | --- |
| 站点 | 站点 | `sites` | `/sites` | 保留 |
| 站点 | 页面 | `pages` | `/pages` | 从「系统」组移出；label `Pages` → `页面` |
| 流量 | 概览 | `dashboard` | `/dashboard` | 保留 |
| 流量 | 流量 | `traffic` | `/traffic` | 保留 |
| 流量 | 封禁 | `bans` | `/bans` | 保留 |
| 平台 | 文件 | `files` | `/files` | 分组「系统」→「平台」 |
| 平台 | 设置 | `settings` | `/settings` | **新增 route name**（原来 redirect 到 `/sites/0/settings`） |
| 平台 | 账号 | `users` | `/users` | 分组改名 |
| 平台 | API Key | `api-keys` | `/api-keys` | 保留 |

站点作用域（`nav.ts:53-66` → 6 项）：

| 项 | route name | 路径 | 变更 |
| --- | --- | --- | --- |
| 概览 | `site-overview` | `/sites/:id` | 保留 |
| 页面 | `site-pages` | `/sites/:id/pages` | **新增 route name**，复用 `PagesView`，`props.route.meta.siteId` 或 `route.params.id` 决定作用域 |
| 规则 | `site-rules` | `/sites/:id/rules` | 保留 |
| 证书 | `site-certs` | `/sites/:id/certs` | 保留 |
| 流量 | `site-traffic` | `/sites/:id/traffic` | 保留 |
| 站点设置 | `site-settings` | `/sites/:id/settings` | **route name 保留**，组件从 `SettingsView`（全局设置）换成新的 `SiteSettingsView` |

### 3.2 「全局作用域 `/sites/0`」怎么处理（PRD §8.2 风险 1）

原则：**路由不动，语义不动，只换入口与标签**。`siteId=0` 仍是「全局规则 / 全局证书」的作用域（`rules.rs` 用 `site_id IS NULL`、`CertsView.vue:33` 用 `serverNames` 比对），只是：

- `/sites/0/settings` 改为 redirect 到 `/settings`（新增 `settings` 一级页），全局设置不再寄生在伪站点上；
- `/sites/0/rules`、`/sites/0/certs`、`/sites/0/traffic` 保持；`siteGroups(0)` 仍返回 5 项（概览/规则/证书/流量/设置→指向 `/settings`）；
- `DefaultLayout.vue:40` 的「全局配置」文案统一；`SitesView.vue:182` 的按钮文案改为「全局配置」且**跳到 `/sites/0/rules`**（现在是跳到概览，PRD §3.3 已指定取前者）；
- 旧路径兼容：`/settings` 原本就 redirect 到 `/sites/0/settings`，本轮改为一级页；`/sites/0/settings` → redirect 到 `/settings`。两边互换，不产生死链。

### 3.3 组件与文件清单

新增（全部满足 ≤600 行硬约束，`xtask size check` 只扫 `frontend/src/**/*.vue`）：

| 文件 | 行数量级 | 职责 |
| --- | --- | --- |
| `components/EmptyState.vue` | ~70 | 图标 + 一句说明 + 0~2 个动作按钮（PRD P0-5；被 9 个列表页与移动端复用） |
| `components/ConfirmDanger.vue` | ~90 | 危险操作确认：对象名 + 影响面条数 + 不可撤销；导出 `confirmDanger(t, {…})` 封装 `useDialog` 的 loading/禁用 |
| `components/Panel.vue` | ~50 | 卡片容器（标题/副标题/右侧动作/`#extra`），替代各处手搓 `<n-card>` |
| `components/StatTile.vue` | ~55 | KPI 块（label / value / unit / tone / icon），Dashboard 与站点页共用 |
| `components/HostChips.vue` | ~60 | Host 列表（超长省略 + tooltip 全量 + 通配符标记） |
| `components/site/SiteStatusBadge.vue` | ~60 | 站点状态：能访问 / 未就绪 / 已停用 / 缺证书 / TLS 未启用 |
| `components/site/SiteWizard.vue` | ~180 | 建站向导壳：5 步状态机、步骤条、串行创建、失败保留已成功项（PRD §5） |
| `components/wizard/StepType.vue` | ~150 | 第 1 步：类型卡 + 名称 + Host（含冲突检测与预览清单） |
| `components/wizard/StepSource.vue` | ~190 | 第 2 步：A 上游 / B 目录 + 上传 / C 跳转目标与状态码（含 `dir` 留空告警） |
| `components/wizard/StepHttps.vue` | ~130 | 第 3 步：读 `tlsListen` 决定「阻断提示」还是「自签 / 跳过」 |
| `components/wizard/StepCheck.vue` | ~150 | 第 4 步：检查清单（4~6 条，来源见 §3.7） |
| `components/wizard/StepDone.vue` | ~120 | 第 5 步：结果列表 + 四个出口 + 可复制 `curl -I` |
| `components/site/SiteFormFields.vue` | ~150 | 站点字段表单（`:rules` + `:model`），站点设置页与向导共用，避免两套校验 |
| `views/SiteSettingsView.vue` | ~230 | 站点设置（PRD P0-4 第 2 条）+ 危险区 |
| `stores/ui.ts` | ~60 | `canWrite`（由 `auth.role` 派生）+ 全局 `scope`（全局/站点）+ 覆盖层状态（移动端抽屉） |
| `composables/useLatest.ts` | ~35 | 请求序号守卫（PRD §6 的 #20/#21/#22 都用它）：只接受最后一次请求的响应 |

修改：

| 文件 | 现状行数 | 改动要点 | 改后预计 |
| --- | --- | --- | --- |
| `router/index.ts` | 51 | 加 `settings` 一级路由、`site-pages`、`site-settings` 换组件；路由名为单行 `name: 'x'`（`xtask/src/scan.rs:88-96` 按行抓） | ~75 |
| `layouts/nav.ts` | 72 | 三组 9 项 + `siteGroups` 6 项 + `dockKeys` 新增 `more` | ~95 |
| `layouts/AppDock.vue` | 64 | 第 5 格改「更多」抽屉，抽屉内容取 `nav.ts` 全量 | ~80 |
| `layouts/AppSidebar.vue` | 248 | 复用抽屉组件；底部运行态改由 `/health` 驱动（PRD #30） | ~250 |
| `layouts/AppTopbar.vue` | 289 | 站点作用域副标题 + 只读徽标 + `canWrite` 提示 | ~290 |
| `layouts/DefaultLayout.vue` | 191 | 全局配置标签统一、应急防护提示文案、`padding-bottom: var(--dock-h)` | ~195 |
| `views/DashboardView.vue` | 181 | 四段重构（待办条 / 站点状态 / 流量 / 折叠的机器负载）+ 空状态 | ~230 |
| `views/SitesView.vue` | 231 | 卡片化 + 状态列 + 搜索筛选 + 空状态；删除弹窗改 `ConfirmDanger`；主按钮「打开站点」 | ~250 |
| `views/SiteDetailView.vue` | 219 | 三个直答（能否访问 / HTTPS / 最近 24h 请求）+ 缺证书卡 + `useLatest` | ~240 |
| `views/PagesView.vue` | 225 | 站点作用域复用（按 `siteId` 过滤 + 保存默认带入）、空状态带按钮、`dir` 留空告警、同域名站点提示、协议修正 | ~280 |
| `views/CertsView.vue` | 186 | 剩余天数分级、`useLatest`、弹窗改 `.form-modal`、打开即 reset、删除前列使用方 | ~240 |
| `views/SettingsView.vue` | 363 | 5 组 + 去 `!important` + 去改口令 + consolePath 二次确认与新地址跳转 | ~330 |
| `views/TrafficView.vue` | 486 | 枚举中文化 + hash query 保留筛选 + 响应式抽屉 | ~470 |
| `views/RulesView.vue` | 562 | 中文标签/动作 + 筛选 + `useLatest`（**已贴近 600 上限**，改动只允许「等量替换」，禁止新增模板块） | ≤590 |
| `views/BansView.vue` | 151 | 文案与空查询反馈 | ~155 |
| `views/ApiKeysView.vue` | 212 | scope 清单对齐后端（去 `waf`，补 `users`/`apikeys`） | ~215 |
| `views/ProfileView.vue` | 147 | 收编改口令；返回概览用 `name: 'dashboard'` | ~150 |
| `views/LoginView.vue` | 142 | 副标题文案、单一提交入口 + `loading` 守卫、redirect 取首个值并校验 | ~140 |
| `components/ResponsiveTable.vue` | 76 | 渲染函数直接返回 vnode；接 `#empty` slot；手机复用 `EmptyState` | ~85 |
| `components/traffic/RequestList.vue` | 132 | HIT/MISS → 中文；阈值不写死 70 | ~135 |
| `stores/auth.ts` | 54 | 区分「未登录」与「请求失败」（PRD #24）；把 `ready` 只在明确结论时置 true | ~65 |
| `api/client.ts` | 50 | 401 跳转带 `redirect`（真实位置是 `:44-46`，**PRD 写的 `:311-317` 已失效**，见 §3.8） | ~55 |
| `test/mount.ts` | 47 | 补 `site-pages` / `settings` 路由（否则新页的 spec 挂不起来） | ~52 |

新增测试（Vitest，沿用 `views/__tests__/*.spec.ts` 与 `components/traffic/__tests__/` 的写法）：

- `views/__tests__/dashboard.spec.ts`：0 站点时出现空状态与「新建站点」；有站点时出现状态区
- `views/__tests__/site-wizard.spec.ts`：Host 冲突阻断、`tlsListen` 为空时的阻断提示、串行失败保留已完成项
- `views/__tests__/site-settings.spec.ts`：字段级校验错误显示在对应控件下
- `components/__tests__/confirm-danger.spec.ts`：确认按钮 loading 期间二次点击只触发一次回调
- `views/__tests__/pages-scope.spec.ts`：站点作用域只列本站点页面，保存默认 `siteId`
- `views/__tests__/copy.spec.ts`：断言界面不含 `HIT`/`MISS`/`bypass`/`WAF`/`Upgrade` 等禁用词（PRD §7 验收）

### 3.4 状态与数据流

- `stores/auth.ts` 加 `canWrite = computed(() => role.value === 'admin')`；`stores/ui.ts` 承载 `scope`（`global` / `site:<id>`）与抽屉开合，避免每个视图各算一遍 `isGlobalScope`（现在 `DefaultLayout.vue:40`、`nav.ts:53`、`SiteDetailView.vue` 各算一份）。
- 站点作用域的「当前站点」来源唯一化：`SiteDetailView` 及 5 个子页都从 `route.params.id` 读，通过 `useSiteScope()` 组合式拿到 `{ siteId, isGlobal, site }`，`site` 从 `sitesStore`（新增，`stores/sites.ts`，全量 1 次拉取、写操作后 `refresh()`）取。这样：
  - 顶栏副标题（`AppTopbar.vue:66`）与站点设置页共享同一份数据，保存后「当场刷新」不再各自请求（PRD P0-4 验收第 2 条）；
  - 冲突检测（首屏待办条、站点列表标签、向导第 4 步）都用这一份数据，口径一致；
  - `useSiteScope` 内部用 `useLatest` 防竞态（PRD #20/#21）。
- 请求层不变（`openapi-fetch` + `schema.d.ts`）；新增接口进 `api/index.ts` 的 `api.*` 对象，类型从生成的 `components['schemas'][...]` 取。

### 3.5 交互缺陷修复对照（PRD §6 逐条）

| # | 级别 | 修复点 | 验证方式 |
| --- | --- | --- | --- |
| 1 | P0 | `SitesView` 弹窗下线，字段迁到 `SiteFormFields.vue`，用 `:model` + `:rules`（必填、长度、端口范围 1..65535、scheme 枚举）；错误走 `n-form-item` 内联 | `site-settings.spec.ts`：清空名称提交 → 断言错误文案出现在 `.n-form-item-feedback` 内，且没有 `POST` 请求 |
| 2 | P0 | 后端 409（§3.7 T04）；前端在向导第 4 步与 `SiteFormFields` 提交前先跑 `listSites + listPages` 预检并指名占用者 | e2e `site_host_conflict_returns_409`；`site-wizard.spec.ts` |
| 3 | P0 | `ConfirmDanger` 内 `loading` 状态 + `disabled`，并区分「已不存在」（`api/index.ts` 的 `messageOf` 遇到 404 时返回「这个对象已经不存在了」而不是「请求失败」） | `confirm-danger.spec.ts`（连点两次只 1 次回调）；手动 Network 面板确认只有 1 条 DELETE |
| 4 | P0 | 删除站点的影响面按实际条数生成：`规则 N 条 / 页面 M 条 / 证书不删除`；N/M 由 `sitesStore` 关联数据算出（`GET /api/rules`、`GET /api/pages` 已够用） | 断言确认框文本含数字，且与实际删除后的列表变化一致 |
| 5 | P0 | `api/client.ts:44-46` 的 401 分支改为 `window.location.hash = '#/login?redirect=' + encodeURIComponent(location.hash.slice(1))`；`LoginView` 登录成功后 `router.replace(redirect)` | 手动：会话过期后点任一页面 → 登录 → 回到原页 |
| 6 | P0 | `consolePath` 保存：二次确认 + 保存成功后展示新地址 + 「跳转到新地址」按钮（`consoleBase` 是模块加载时算死的 `api/client.ts:13`，本轮不改这个实现，只在 UI 上引导） | 手动：改路径后不出现整屏 404 |
| 7 | P0 | `dockKeys` 第 5 格 `more`；`AppDock.vue` 弹抽屉复用 `AppSidebar` 的清单渲染（抽 `useNavGroups()` 一份数据） | 375×667 手动走查，9+6 个入口 ≤2 次点击 |
| 8 | P0 | `stores/ui.ts` 的 `canWrite`；所有写按钮 `:disabled="!canWrite"` + `title="只读账号不能修改"`；危险操作入口 `v-if="canWrite"` | 手动：viewer 账号 Network 里除 GET 外 0 请求 |
| 9 | P1 | 「打开」协议由 `systemInfo.tlsListen` 非空 && 该域名有证书 → https，否则 http（`PagesView.vue:131`） | 单测：mock `systemInfo` 两种取值断言 href |
| 10 | P1 | `dir` 为空时 `n-alert` 告警「会把 data/files 下所有文件挂出去」 | `pages-scope.spec.ts` |
| 11 | P1 | 保存 Page 前比对站点 Host，命中则确认框「这个域名会改由页面响应，站点 X 不再回源」 | 单测 |
| 12 | P1 | 空状态带「上传页面」「去文件」两个按钮（`EmptyState`） | 单测 |
| 13 | P1 | `CertsView.vue:143,163` 两个弹窗 class 改 `.form-modal` | 手动 375px 视口 |
| 14 | P1 | 站点↔证书关联展示：`SiteDetailView` 与 `CertsView` 都用 `matchCerts(site, certs)` 帮助函数（放在 `utils/certs.ts`），通配符命中要显示「通配」徽标 | 单测：`*.a.com` 站点 + `a.a.com` 证书 → 判为命中并标通配 |
| 15 | P1 | 删除证书前用同一 `matchCerts` 反向列出使用它的站点 | 单测 |
| 16 | P1 | 打开自签弹窗时 reset（`SiteSettings/SiteDetail` 上下文下预填站点首个 Host） | 单测 |
| 17 | P1 | `LoginView` 去掉 `@keyup.enter`，只保留 `n-form` 的 `@submit.prevent`，且 `submit()` 开头 `if (loading.value) return` | 单测：`loading=true` 时再触发 submit 只 1 次调用（PRD 标了「需实测」，这个单测能直接定性） |
| 18 | P1 | `ApiKeysView` 的 scope 清单改为从后端常量对齐：`sites/rules/bans/traffic/certs/settings/users/apikeys`（`admin/apikeys.rs:21-23`），去 `waf` | 单测断言清单无 `waf`、含 `users`/`apikeys` |
| 19 | P1 | `RequestList.vue:46` 的 70 阈值改为从 `settings.runtime.botScoreClient` 等读，或只显示分数 + 「偏高」字样（取后者，避免和设置页耦合） | 单测 |
| 20/21 | P1 | `SiteDetailView` 的 `load`/`loadSeries` 走 `useLatest`（请求序号），丢弃过期响应 | 单测：连续两次 `load`，断言最终状态属于第二次 |
| 22 | P1 | `RulesView`、`CertsView` 补 `watch(scopeId, load)`；或统一用 router-view 的 `:key="$route.fullPath"` 强制重挂（选后者，改一处动全局，风险更低但会重挂整页；本轮取前者，四处统一） | 单测：切换 `siteId` 后触发 load |
| 23 | P2 | `theme.ts:83` 加 `matchMedia('(prefers-color-scheme: dark)')` 的 `change` 监听 | 手动 |
| 24 | P2 | `auth.ts` 的 `fetchMe` 区分：探测请求失败（网络）不置 `ready`，只有明确 `authenticated:false` 才置 true | 单测 |
| 25 | P2 | 守卫里复用同一个 in-flight promise | 单测 |
| 26 | P2 | `BansView.vue:78-85` 空输入时 `message.info('先填一个 IP')` | 单测 |
| 27 | P2 | `FilesView` 上传中禁用入口 + 进度文本 | 手动 |
| 28 | P2 | `TrafficView.vue:47` 抽屉宽度响应式 | 手动 |
| 29 | P2 | 改口令只留 `ProfileView`，文案统一一句 | 单测 |
| 30 | P2 | 侧栏底部运行态由 `sessionProbe`/`health` 驱动，探不到不显示（文案「运行中」+ 不可点） | 单测 |
| 31 | P2 | `ResponsiveTable` 用渲染函数（`() => vnode`），接 `#empty` | 单测 |
| 32 | P2 | `LoginView.vue:26` 的 redirect 取数组首项并校验以 `/` 开头 | 单测 |
| 33 | P2 | `ProfileView.vue:96` 改 `router.push({ name: 'dashboard' })` | 单测 |

### 3.6 文案去 AI 味执行规则

执行方式（可机械执行，避免「一人一个风格」）：

1. **只按 PRD §7.5 的 16 条 + §7.5 末尾的 5 条「同类项」改**，不多改、不漏改。每条改动在 PR 描述里逐条打钩，附改前/改后文本。
2. 改写受三张表约束：术语表（§7.2：站点/ Host / 上游 / 页面 / 证书 / 规则 / 应急防护 / 本机）、动词表（§7.3 的正清单）、错误公式（§7.4：发生了什么 + 改哪一格 + 改成什么；不用「系统」「操作」当主语，不用感叹号与「抱歉」）。
3. 新增文案（本轮新建的组件里必然有新句子）先写「三问」：会不会承诺未来？是不是在宣布没有数据支持的状态？说的是后果还是形容词？三问都过才允许进代码。
4. 技术精度不许压缩：PRD §7.6 列的 3 句（`RulesView.vue:377`、`SettingsView.vue:322`、`PagesView.vue:121`）保持原样，改文案的 PR 里不许删。
5. 空状态文案「桌面与手机逐字相同」由单一组件（`EmptyState`）保证：文案只允许写在一个地方。

验收（可自动化的部分全部自动化）：

```
grep -rn "HIT\|MISS\|bypass\|Upgrade\|site / method / path / condition" frontend/src --include=*.vue --include=*.ts
grep -rni "waf" frontend/src --include=*.vue
grep -rn "下一版\|即将支持\|敬请期待\|一键\|智能\|赋能\|无缝\|极致\|轻松\|强大" frontend/src
```
三条都必须为空（第一条允许命中 `components/traffic/` 之外的 schema 类型定义与证据层原始值展示，规则是「界面文案」，实现上用 `views/__tests__/copy.spec.ts` 断言组件渲染文本，比 grep 更准；grep 用于兜底扫描）。抽样人工校验：从 `api/index.ts:messageOf` 的 5 个错误分支各造一次错，确认都答得出「改哪一格」。

### 3.7 与后端的契约（PRD §8.1 的七个问题，逐个作答）

| # | PRD 问题 | 结论 | 说明 |
| --- | --- | --- | --- |
| 1 | `POST/PUT /api/sites` 是否加 Host 冲突 409 | **加** | 现状是后建站点静默接管（实测：后建的 `demo-shadow` 立刻接管 `demo.local`，原站点收到 502 都没有提示）。判定逻辑放在 `store.rs` 的 `validate_site` 附近：`SELECT id, name FROM sites WHERE server_names LIKE ? AND id != ?` 不够准（`server_names` 是 JSON），改为在内存里用编译好的 `SiteTable` 判（`state.rs:60-85` 已有匹配逻辑），抽出 `SiteTable::conflicts(server_names, except_id) -> Vec<(i64, String)>` |
| 2 | `kind=redirect` 站点能否留空上游 | **放宽校验，但数据面短路** | `store.rs:123-139` 允许 `upstream_host` 为空；`proxy.rs:418` 在 `site_base(&site)` 之前加一句「空上游就返回 502 + 错误码 `upstream_not_configured`」，避免拼出 `http://:80` 这种坏 URL。这样 C 类型不依赖占位值，也不会出现「规则被删后站点变成神秘错误」 |
| 3 | 是否新增 `/api/sites/bootstrap` 与 `/api/sites/{id}/readiness` | **做 readiness，本轮不做 bootstrap** | readiness 收益/成本比高（向导第 4 步 + 站点概览 + 首屏待办条三处共用一份判定，否则要打 5 个接口各算一遍，而且是 PRD 断点 17「没有上线验证」的唯一可落地解）；bootstrap 是「原子建站」，收益是省掉重试逻辑，风险是新增一个多资源事务型接口 + 上游级联校验，本轮工作量放不下，前端按 §5.3 串行 + 重试实现，冲突校验由 409 兜住（竞态窗口只在「检查后、创建前」的毫秒级，可接受） |
| 4 | `tls_listen` 是否可热改 | **不做** | 要重开监听端口，风险高于收益；向导第 3 步与首屏待办条明示，不暗示「一键 HTTPS」 |
| 5 | 站点排序 `id DESC` | **不改** | 冲突校验上线后「接管顺序」不再有可观测差异（冲突在建站时就被拒）；改排序会连带影响 `store.rs:44`、回放（`admin/traffic.rs:190` 的 `match_host_name`）等 5 处调用，不值得 |
| 6 | `PagesView` 的 `siteId` 过滤在服务端还是前端 | **前端** | `GET /api/pages` 全量返回（站点数 ≤ 几十），后端不动；`PagesView` 用 `props` 或路由元数据决定作用域 |
| 7 | 移动端抽屉是否复用 `nav.ts` | **复用** | `nav.ts` 已是唯一定义处（`nav.ts:17` 注释），抽 `useNavGroups(scope)` 供侧栏与抽屉共用 |

#### 新增接口：`GET /api/sites/{id}/readiness`

```
路径/方法:  GET /api/sites/{id}/readiness       （挂在 protected 路由组，require_auth）
权限:       会话 admin/viewer 均可（只读）；API Key 需要 sites:read
path param: id = i64，站点 id；id <= 0 一律 404（全局作用域不是站点）

200 body:
{
  "items": [
    { "key": "host_unique",    "status": "ok|warn|fail", "message": "已被站点 demo(#3) 占用" },
    { "key": "upstream_valid", "status": "...", "message": "..." },
    { "key": "cert_present",   "status": "...", "message": "..." },
    { "key": "tls_listen",     "status": "...", "message": "..." },
    { "key": "page_ready",     "status": "...", "message": "..." },
    { "key": "enabled",        "status": "...", "message": "..." }
  ],
  "sample": { "lastRequestAt": 1735200000, "requests24h": 0, "status5xx": 0 }   // lastRequestAt 可为 null
}

错误码:
  401 unauthorized            未登录
  403 forbidden              Key 缺 sites:read
  404 site_not_found         站点不存在（含 id<=0）
```

实现落点（都在现有文件里加函数，不新建文件）：

- `backend/src/admin/sites.rs:readiness`：组装响应；`plane` 记为 `backend/src/admin/sites.rs:readiness`
- `state.rs`：加 `SiteTable::conflicts(names: &[String], except: Option<i64>) -> Vec<(i64, String)>`（复用 `find_host` 的归一化规则 `state.rs:61`），并在 `readiness` 里用
- `store.rs`：加 `site_readiness_sample(pool, site_id, since_ts) -> (Option<i64>, i64, i64)`（最近请求时间 / 24h 计数 / 5xx 计数），一条 SQL 搞定，走 `traffic_logs` 的 `site_id` 索引
- 证书判定：用 `store::list_certs`（已是公开函数）+ `tls.rs:51-53` 的 `TlsStore::domains()`（支持 `*.x` 通配），不要在两次查询里各写一份匹配逻辑 —— 抽 `certs::matches(host, cert_domains) -> bool`
- 上游判定：与 `store.rs:130-135` 同一套规则，抽成 `sites::upstream_problem(site) -> Option<String>` 两处共用

新增接口的工程链路（**必须按这个顺序做，否则门禁会红**）：

```
1) backend/src/admin/mod.rs  base_routes() 里加 .route("/api/sites/{id}/readiness", get(sites::readiness))
2) capabilities.yaml  新增能力条目（见下）
3) backend/tests/api.rs  新增 e2e 函数（名字必须与 capabilities 的 e2e 字段一致）
4) cargo run --manifest-path xtask/Cargo.toml -- openapi gen     # 重新生成 frontend/openapi.json
5) cd frontend && pnpm gen:api                                    # 重新生成 src/api/schema.d.ts
6) cargo run --manifest-path xtask/Cargo.toml -- check            # 六道闸必须 6/6
7) pnpm build && pnpm test                                        # 前端构建与单测
```

capabilities 需要动的条目（精确到 id）：

| 动作 | 条目 | 说明 |
| --- | --- | --- |
| 新增 | `console.site_readiness`（建议 id）`status: implemented`，`surface: ["console:site-overview","console:site-settings","rest:/api/sites/{id}/readiness"]`，`plane: backend/src/admin/sites.rs:readiness`，`e2e: site_readiness_reports_gaps_and_samples`，`since: "neo-2.0.0-a17"` | 新增路由必须登记，否则 `capabilities check` 报「路由没有登记在任何能力里」（`xtask/src/capabilities.rs:345-352`） |
| 改 | `settings.kv`、`settings.runtime`、`console.path`、`attack.gate` 四条（`capabilities.yaml:375、383、392、539`）的 `console:site-settings` → `console:settings` | 全局设置页换了路由名；不改会同时报「页面没登记」与「登记了但路由里没有」（`:243` 与 `:352`） |
| 改 | `pages.*` 那条（`capabilities.yaml:507`）的 surface 追加 `console:site-pages` | 站点作用域页面是同一个后端能力，两个入口 |
| 新增/改 | `console.site_settings`（建议新增）：`surface: ["console:site-settings","rest:/api/sites/{id}"]`，`plane: backend/src/admin/sites.rs:update`，`e2e` 用现有 `site_crud_and_proxy_pipeline` | 站点设置页是新界面，必须有独立能力条目指向后端 |
| 改 | `sites.*` 那条（`capabilities.yaml:81`）的 e2e 或新增 `site_host_conflict_returns_409` | Host 冲突校验是新语义，要有断言 |
| 版本 | `version.json` 的 `version` 与 `since` 同步 bump（建议 `neo-2.0.0-a17` / `+1`） | `since` 必须与 `version.json` 一致（`capabilities.yaml` 头部注释第 247 行附近） |

> 提醒（很容易踩）：`xtask/src/scan.rs:88-96` 抓前端路由名的方式是**逐行找 `name: '`**，所以 `router/index.ts` 里新路由的 `name` 必须写成单行 `name: 'settings'`，不能换行或提前用变量。

### 3.8 给工程师的三处「文档/直觉不准」提醒

1. PRD §2 S1 与 §6 #5 都写 `api/client.ts:311-317`，但该文件只有 **50 行**，401 跳转的真实位置是 `api/client.ts:44-46`（`window.location.hash = '#/login'` 那一句）。按行号找会找不到。
2. `capabilities.yaml:13` 的注释要求 `since` 与 `version.json` 的 `version` 一致，所以 T04 里新增的 `since: "neo-2.0.0-a17"` 必须配 `version.json` 的 `version` bump（当前 `neo-2.0.0-a16` / `versionCode 216`）。`product_version()` 是 `include_str!` 编译期注入的（`admin/system.rs:22`），bump 后要重新构建，`/health` 里的版本号才会变。
3. `xtask size check` 只扫 `frontend/src/**/*.vue`（`xtask/src/size.rs:9` 的 `scan::files(&repo.root, "frontend/src", "vue")`），所以新增的 `stores/*.ts`、`composables/*.ts` 不受 600 行约束 —— 但别因此把逻辑塞进 `.ts` 来规避，拆分的目的是可读性。

---

## 4. 系统设计补充

### 4.1 实现思路与关键技术点

| 难点 | 方案 | 依据 |
| --- | --- | --- |
| 建站是跨 3~4 个资源的复合动作 | 前端串行 + 幂等重试 + 权威冲突校验（409）；不做后端事务型 bootstrap | §3.7 第 3 条 |
| 上线验证没有健康探针 | 用 readiness 聚合「配置是否自洽」+「最近有没有请求」；文案必须写「最近没有访问记录」而不是「站点未通过检测」 | PRD §8.2 风险 5 |
| 站点作用域多处各自算 | 抽 `useSiteScope` + `stores/sites` 单一数据源 | §3.4 |
| 竞态（快速切站点） | `useLatest` 请求序号守卫 | PRD #20/#21 |
| 只读账号可见性 | 全局 `canWrite` + 控件级 `disabled` | PRD P0-7 |
| 文案一致性 | 术语表 + 动词表 + 错误公式；文案只写一处 | §3.6 |
| 600 行硬约束 + 562 行的 `RulesView` | 新功能一律进新组件；`RulesView` 只允许等量替换 | `xtask/src/size.rs:9-13` |
| 门禁（capabilities / openapi） | 路由名一行、surface 登记、e2e 函数名一致、openapi 重生链 | §3.7 |

没有引入任何新框架：Vite + Vue 3 + Naive UI + UnoCSS + Pinia + openapi-fetch 现有栈够用；一个可选依赖都不加（`components/` 里新件全用现有 `tokens.css` 变量，符合 PRD §8.2 风险 4「.vue 里不允许写色值」）。

### 4.2 后端改动清单（文件级）

| 文件 | 改动 |
| --- | --- |
| `backend/src/attack.rs` | 挑战 nonce 可复用 + 绑定 IP + 容量上限 + 去掉每请求全表 retain |
| `backend/src/traffic.rs` | `pseudo_rand` 溢出修复；聚合按组 upsert |
| `backend/src/proxy.rs` | 统一头净化（X-Real-IP / Forwarded / XFP / XFH）；空上游短路；缓存键加 site id；delay 采样决策 |
| `backend/src/upgrade.rs` | 头净化与 XFP 口径对齐；连接超时；TLS ClientConfig 缓存 |
| `backend/src/state.rs` | `set_nodelay`；`upstream_timeout` 运行期参数；`SiteTable::conflicts`；`trafficSampleRate` 读数修正 |
| `backend/src/config.rs` | 新增 `acme_allow_private_directory`、`acme_directory_hosts`（可选）、`upstream_timeout_ms` 默认值 |
| `backend/src/acme.rs` | directoryUrl 校验 + admin 级校验 + 渐变清理 token + account.json 0600 + 错误文案收敛 |
| `backend/src/rules.rs` | `is_url` 校验控制字符；规则按首段建索引 |
| `backend/src/compress.rs` | 压缩结果 memo（与 `cache.rs` 协作） |
| `backend/src/cache.rs` | `CacheEntry` 增加压缩 memo 槽 |
| `backend/src/pages.rs` | ETag / If-None-Match → 304；`resolve` 校验次数 |
| `backend/src/admin/mod.rs` | `system/info` 与 `openapi.json` 移入 protected；控制台静态安全响应头与缓存头；viewer 白名单化 |
| `backend/src/admin/sites.rs` | Host 冲突 409；`readiness` |
| `backend/src/admin/apikeys.rs` | 禁止 Key 建 Key；RESOURCES 调整 |
| `backend/src/store.rs` | `validate_site` 放宽空上游；`site_readiness_sample`；证书匹配 helper |
| `backend/src/main.rs` | 入站 `header_read_timeout` + 并发上限（独立提交，可回滚） |
| `backend/tests/api.rs` | 新增/修改的 e2e（清单见 §5 各任务验收） |
| `capabilities.yaml` | 见 §3.7 表 |
| `frontend/openapi.json` + `frontend/src/api/schema.d.ts` | `openapi gen` + `pnpm gen:api` 产物 |

### 4.3 数据结构（classDiagram）

```mermaid
classDiagram
    class SiteScope {
        +siteId: number
        +isGlobal: boolean
        +site: Site | null
        +refresh(): Promise~void~
    }
    class SitesStore {
        +sites: Site[]
        +pages: Page[]
        +certs: Cert[]
        +loaded: boolean
        +refreshAll(): Promise~void~
        +conflictsOf(names: string[]): Conflict[]
        +certStatusOf(site: Site): CertState
    }
    class UiStore {
        +canWrite: boolean
        +drawerOpen: boolean
        +openDrawer(): void
    }
    class AuthStore {
        +username: string
        +role: string
        +ready: boolean
        +fetchMe(): Promise~boolean~
        +login(u: string, p: string): Promise~void~
    }
    class WizardState {
        +step: number
        +kind: "proxy" | "pages" | "redirect"
        +name: string
        +hosts: string[]
        +upstream: UpstreamDraft
        +page: PageDraft
        +redirect: RedirectDraft
        +https: HttpsDraft
        +created: CreatedRefs
        +canNext(): boolean
        +submit(): Promise~void~
    }
    class Readiness {
        +items: ReadinessItem[]
        +sample: ReadinessSample
    }
    class ReadinessItem {
        +key: string
        +status: "ok" | "warn" | "fail"
        +message: string
    }
    class ReadinessSample {
        +lastRequestAt: number | null
        +requests24h: number
        +status5xx: number
    }
    class Conflict {
        +kind: "site" | "page"
        +id: number
        +name: string
    }
    class CertState {
        +matched: string[]
        +wildcard: boolean
        +daysLeft: number
    }
    class SiteTablePatch {
        +conflicts(names: string[], except: number?): Vec~Conflict~
    }
    class SiteReadinessHandler {
        +readiness(st, id): AppResult~Readiness~
    }

    UiStore --> AuthStore : canWrite 派生自 role
    WizardState --> SitesStore : 预检复用
    WizardState --> UiStore : 只读禁用
    SitesStore --> Conflict
    SitesStore --> CertState
    SiteScope --> SitesStore
    SiteReadinessHandler --> Readiness
    Readiness --> ReadinessItem
    Readiness --> ReadinessSample
    SiteTablePatch --> Conflict
```

### 4.4 关键调用流程（sequenceDiagram）

```mermaid
sequenceDiagram
    participant U as 站长
    participant W as SiteWizard
    participant S as SitesStore
    participant A as api(schema.d.ts)
    participant H as admin/sites.rs
    participant ST as store.rs
    participant P as proxy.rs

    U->>W: 打开建站向导
    W->>S: refreshAll()
    S->>A: GET /api/sites + GET /api/pages + GET /api/certs
    A-->>S: 全量快照
    U->>W: 填类型/名称/Host
    W->>S: conflictsOf(hosts)
    S-->>W: 命中占用者（站点 demo #3）
    W-->>U: 字段级红字 + 「改名继续 / 去看那个站点」
    U->>W: 填内容来源（proxy/pages/redirect）
    W->>A: GET /api/system/info（tlsListen）
    A-->>W: tlsListen = ""
    W-->>U: 第 3 步阻断提示（不暗示一键 HTTPS）
    U->>W: 第 4 步检查
    W->>H: GET /api/sites/{id}/readiness（已有站点场景）
    H->>ST: site_readiness_sample(site_id, now-86400)
    H->>ST: list_certs()
    H-->>W: items[] + sample
    W-->>U: 通过 / 注意 / 不通过 清单
    U->>W: 点「创建」
    W->>A: POST /api/sites
    A->>H: create()
    H->>ST: validate_site + 冲突检测
    alt Host 冲突
        ST-->>H: 冲突条目
        H-->>A: 409 host_conflict + conflict{kind,id}
        A-->>W: 字段级错误
    else 通过
        ST-->>H: site.id
        H-->>A: 201 Site
        A-->>W: site.id
        W->>A: POST /api/rules（kind=redirect 时）
        W->>A: POST /api/pages（kind=pages 时）
        W->>A: POST /api/certs/self-signed（第 3 步选了自签时）
        W-->>U: 第 5 步：结果 + 打开站点 / 看流量 / 查证书 / curl -I
    end

    Note over P,U: 访问验证：proxy.rs 对空上游短路，返回 502 upstream_not_configured
```

---

## 5. 任务分解（T01–T12）

优先级口径：**P0 安全修复 > P0 工程阻断/契约 > P0 建站体验与 UI 骨架 > P1 交互修复与文案 > P2 其余**。每个任务给出目标、精确文件、要点、验收（命令或断言）、依赖。

### T01（P0·安全）挑战闸门与流量落库的紧急缺陷

- 目标：修掉两个「默认配置下必然出问题」的高/中危缺陷
- 文件：`backend/src/attack.rs`、`backend/src/traffic.rs`、`backend/tests/api.rs`
- 要点：
  1. `ChallengeStore` 的 value 改 `{ issued_at: Instant, ip: IpAddr }`，`verify(nonce, ip)` 不删除，TTL 600s→120s；`issue` 加容量上限（默认 50 万）与「仅触顶时清理」；去掉 `verify`/`issue` 里的无条件 `retain`（`attack.rs:109、124`）；`gate()` 把 `ip` 传下去（`attack.rs:191-219` 已有 `ip`）
  2. `traffic.rs:247` 的乘法改 `wrapping_mul`，常数提常量；补单测
  3. 互补的单元测试：`challenge_nonce_is_reusable_within_ttl`、`challenge_store_is_bounded`
- 验收：
  - 单元测试全绿：`cargo test --manifest-path backend/Cargo.toml`
  - e2e 新增 `challenge_nonce_allows_consecutive_subrequests`（同 cookie 连打 3 次都 200）
  - 复跑 §2.3 的 U2 档：挑战模式 100 并发 RPS 应 ≥ 限速模式的一半（当前 2170 / 21282）
  - 默认采样率（0.05）下连发 50 个请求，`rp.log` 里 `grep -c panicked` 为 0
- 依赖：无

### T02（P0·安全）上游信任边界与信息暴露面

- 目标：把转发出去的「来源 IP / 协议 / Host」三件事说真话；把运行期信息收回登录后
- 文件：`backend/src/proxy.rs`、`backend/src/upgrade.rs`、`backend/src/admin/mod.rs`、`backend/tests/api.rs`
- 要点：
  1. `forward()` 头净化补三项：删 `x-real-ip` 后按 `client_ip` 重写、删 `forwarded`、`x-forwarded-proto` 改用**入口** scheme（新增参数，调用点用 `proxy.rs:130-134` 已有的 `scheme` 与 `request_is_https`）；`x-forwarded-host` 用完整 Host（含端口）
  2. `upgrade.rs:124-130` 同口径（隧道现在连 XFF 都是透传的）
  3. `admin/mod.rs:359-366` 把 `/api/system/info`、`/api/openapi.json` 移到 `protected`
  4. `admin/mod.rs:167-169` 的 viewer 豁免改显式 `matches!` 白名单
- 验收：
  - 扩展 `forwarding_headers_are_sanitized`（`backend/tests/api.rs:707`）：加断言 `x-real-ip` 是真实客户端 IP、`forwarded` 不存在或被重写
  - 改 `system_info_reports_runtime_paths`（`backend/tests/api.rs:1837`）：先登录，并新增未登录 401 断言
  - 新增 `forwarded_proto_reflects_client_side_scheme`
  - 手动：伪造头后看 mock 上游回声（同 §1.2 S-03 的命令）确认 `x-real-ip` 已是 `127.0.0.1`
- 依赖：无（与 T01 无文件重叠，可并行）

### T03（P0·安全）ACME 收紧与证书面

- 目标：关掉认证后 SSRF，收紧 ACME 的凭据与清理
- 文件：`backend/src/acme.rs`、`backend/src/config.rs`、`backend/src/admin/mod.rs`（路由权限面）、`backend/tests/api.rs`
- 要点：
  1. `validate`：`directoryUrl` 解析 → scheme 白名单 → 主机 IP（`lookup_host`）必须在公网；`config.rs` 新增 `acme_allow_private_directory: bool`（默认 false）；本地/内网用的人显式打开
  2. `start_issue` 加 `Extension(user)` + `ensure_admin`（`acme.rs:133`）
  3. 状态消息不再透传底层错误字符串（`acme.rs:168` 改为固定文案 + 内部日志）
  4. `account.json` 写完 `set_permissions(0o600)`（`acme.rs:244`）
  5. 挑战 token 清理改成守卫式（任何提前返回都清）
- 验收：
  - 新增 `acme_rejects_private_directory_url`
  - 现有 `acme_issues_certificate_via_http01` 在测试配置里开 `acme_allow_private_directory = true` 后仍绿
  - `ls -l data/acme/account.json` 权限为 `-rw-------`
- 依赖：无

### T04（P0·工程阻断）后端契约：Host 冲突 409 + 空上游 + readiness + openapi 重生

- 目标：给前端一个权威的冲突判定与就绪度接口；打通 openapi/类型生成链
- 文件：`backend/src/store.rs`、`backend/src/state.rs`、`backend/src/admin/sites.rs`、`backend/src/admin/mod.rs`（路由）、`capabilities.yaml`、`backend/tests/api.rs`、`frontend/openapi.json`、`frontend/src/api/schema.d.ts`、`frontend/src/api/index.ts`（新增 `api.siteReadiness`）
- 要点：
  1. `state.rs` 加 `SiteTable::conflicts(names, except_id) -> Vec<(i64,String)>`，归一化规则与 `find_host` 一致（`state.rs:61`）
  2. `admin/sites.rs` 的 create/update：冲突 → `AppError::Conflict`，错误体带 `conflict: {kind, id, name}`（`error.rs` 现有 Conflict 变体，若需扩展 conflict 字段，注意 `frontend/src/api/index.ts` 的 `messageOf` 已支持 `field`）
  3. `store.rs` 的 `validate_site`：允许 `upstream_host` 为空；`proxy.rs:418` 前后加空上游短路 → 502 `upstream_not_configured`
  4. 新增 `GET /api/sites/{id}/readiness`（规格见 §3.7）；`store.rs` 加 `site_readiness_sample`
  5. capabilities 五处改动（§3.7 表）+ `version.json` bump
  6. 走完 `openapi gen` → `pnpm gen:api`
- 验收：
  - `cargo run --manifest-path xtask/Cargo.toml -- check` 六道闸 6/6
  - 新增 e2e：`site_host_conflict_returns_409`、`site_readiness_reports_gaps_and_samples`、`site_with_empty_upstream_returns_502`
  - `cd frontend && pnpm gen:api && pnpm build` 通过（类型不漂移）
- 依赖：T01、T02、T03（同一个 `cargo check` 窗口内收尾；实际编码可并行，合入时按序）

### T05（P0·UI 骨架·基础设施）路由/导航/权限/通用组件

- 目标：把新 IA 的骨架与三个通用组件立起来，后面所有页面都往这个骨架上挂
- 文件：`frontend/src/router/index.ts`、`frontend/src/layouts/nav.ts`、`frontend/src/layouts/AppDock.vue`、`frontend/src/layouts/AppSidebar.vue`、`frontend/src/layouts/DefaultLayout.vue`、`frontend/src/layouts/AppTopbar.vue`、`frontend/src/stores/ui.ts`（新）、`frontend/src/stores/sites.ts`（新）、`frontend/src/composables/useLatest.ts`（新）、`frontend/src/components/EmptyState.vue`（新）、`frontend/src/components/ConfirmDanger.vue`（新）、`frontend/src/components/Panel.vue`（新）、`frontend/src/test/mount.ts`
- 要点：
  1. 路由：加 `settings`（一级）、`site-pages`；`site-settings` 换组件（此时先指向现有 `SettingsView`，T08 换成 `SiteSettingsView`，避免中间态不可用）；`name: 'x'` 必须单行
  2. 导航：三组 9 项 + 站点 6 项 + `dockKeys` 加 `more`；抽 `useNavGroups(scope)` 供侧栏与抽屉共用
  3. `stores/ui.ts`：`canWrite`；`stores/sites.ts`：全量快照 + `conflictsOf` + `certStatusOf`
  4. `EmptyState` / `ConfirmDanger` / `Panel` 三个组件 + 各自单测
  5. `test/mount.ts` 补新路由，否则新 spec 挂不起来
- 验收：
  - `pnpm test` 全绿；`pnpm build` 通过
  - `cargo run --manifest-path xtask/Cargo.toml -- check`：`size check` 无文件 > 600 行；`capabilities check` 的「页面没有登记」在 T04 的 capabilities 改动后清零
  - 手动 375×667：9 个全局入口 + 6 个站点入口 ≤2 次点击可达
- 依赖：T04（`settings`/`site-pages` 需要在 capabilities 里登记）

### T06（P0·UI 骨架）首屏概览与站点列表

- 目标：首屏回答「我有哪些站、哪些能访问、哪些没配好」
- 文件：`frontend/src/views/DashboardView.vue`、`frontend/src/views/SitesView.vue`、`frontend/src/components/StatTile.vue`（新）、`frontend/src/components/site/SiteStatusBadge.vue`（新）、`frontend/src/components/HostChips.vue`（新）、`frontend/src/views/__tests__/dashboard.spec.ts`（新）
- 要点：
  1. Dashboard 四段：待办条 / 站点状态区 / 流量区 / 折叠的机器负载；0 站点换空状态（不显示 CPU/内存）；「数据库忙等」→「数据库等待」
  2. SitesView：卡片化、状态列（HTTPS / 启用 / 来源 / 规则数 / 24h 请求）、Host 冲突告警、主按钮「打开站点」、次级「规则」、搜索与筛选（≤10 站点时不显示筛选器）、空状态双按钮、删除走 `ConfirmDanger`（含实际条数）
  3. 所有写操作受 `canWrite` 约束
- 验收：
  - `dashboard.spec.ts`：sites 为空时渲染出空状态与「新建站点」，且页面文本不含「CPU 使用率」
  - `pnpm build` 通过；30 个站点（可在 spec 里造数据）渲染耗时 <300ms
  - 手动：`grep -ri "waf" frontend/src/views/SitesView.vue` 为空
- 依赖：T05

### T07（P0·UI 骨架）建站向导

- 目标：5 步闭环，PRD §5 的验收口径全过
- 文件：`frontend/src/components/site/SiteWizard.vue`（新）、`frontend/src/components/wizard/StepType.vue`、`StepSource.vue`、`StepHttps.vue`、`StepCheck.vue`、`StepDone.vue`（均新）、`frontend/src/views/__tests__/site-wizard.spec.ts`（新）、`frontend/src/views/SitesView.vue`（入口挂载）
- 要点：
  1. 状态机见 §4.3 `WizardState`；第 4 步检查清单的来源：`conflictsOf`（`SitesStore`）、本地上游校验、`listFiles`、`systemInfo.tlsListen`、本地证书选择
  2. 第 3 步无 `tlsListen` 时只给「跳过」+ 阻断提示；有则给自签/跳过
  3. 串行创建 + 幂等重试（页面/证书重试前先查同名）；不自动回滚
  4. 第 5 步给 `curl -I`（Host 填进去）与四个出口
- 验收：
  - `site-wizard.spec.ts`：冲突阻断、`tlsListen` 为空阻断、串行失败保留已成功项且带重试
  - 手动全流程 5 分钟计时（PRD §8.3 A）
  - 界面不出现「一键」「自动 HTTPS」字样
- 依赖：T04（409/readiness）、T05、T06

### T08（P0·UI 骨架）站点作用域补齐（页面 + 站点设置）

- 目标：进入站点后不离开作用域就能改完这个站点的一切（PRD 断点 8）
- 文件：`frontend/src/views/SiteSettingsView.vue`（新）、`frontend/src/components/site/SiteFormFields.vue`（新）、`frontend/src/views/SiteDetailView.vue`、`frontend/src/views/PagesView.vue`、`frontend/src/views/CertsView.vue`、`frontend/src/views/__tests__/site-settings.spec.ts`（新）、`frontend/src/views/__tests__/pages-scope.spec.ts`（新）
- 要点：
  1. `SiteFormFields` 统一 `:rules`/`:model`，`SiteSettingsView` 与向导共用（避免两套校验）
  2. 站点列表的编辑弹窗下线（PRD P0-4 验收第 3 条：不允许两处都能改同一份字段）
  3. `SiteDetailView` 加三直答（能否访问 / HTTPS / 24h 请求，数据来自 `readiness`）+ 缺证书卡 + 危险区删除（输入站点名才能提交）
  4. `PagesView` 站点作用域（按 `siteId` 过滤、保存默认带入、空状态双按钮、`dir` 空告警、同域名站点提示、协议按 tlsListen+证书决定）
  5. `CertsView` 从站点上下文进入时预填第一个 Host、打开弹窗先 reset、删除前列出使用方
- 验收：
  - `site-settings.spec.ts`：清空名称提交出现字段级错误且不发请求
  - `pages-scope.spec.ts`：站点作用域只列本站点页面；`dir` 为空出现告警
  - 手动：进入任一站点完成六件事（加页面/换上游/开关缓存/签证书/看流量/删站点）不离开作用域
  - 顶栏副标题保存后当场刷新（PRD P0-4 验收第 2 条）
- 依赖：T05、T06

### T09（P1·交互修复）§6 缺陷批量修复

- 目标：PRD §6 中 9–22、26–33 全部复现失败；1–8 由前面任务完成
- 文件：`frontend/src/views/RulesView.vue`、`frontend/src/views/TrafficView.vue`、`frontend/src/components/traffic/RequestList.vue`、`frontend/src/components/ResponsiveTable.vue`、`frontend/src/stores/auth.ts`、`frontend/src/api/client.ts`、`frontend/src/views/LoginView.vue`、`frontend/src/views/ProfileView.vue`、`frontend/src/views/ApiKeysView.vue`、`frontend/src/views/BansView.vue`、`frontend/src/views/FilesView.vue`、`frontend/src/stores/theme.ts`
- 要点：按 §3.5 的表逐条落地；`RulesView` 已 562 行，只允许等量替换（模板块不新增，用 `v-if` 复用现有块）
- 验收：
  - `pnpm test` 全绿（含新增的 `views/__tests__/*` 断言）
  - `cargo run --manifest-path xtask/Cargo.toml -- check` 的 `size check` 无超限
  - 手动：`ApiKeysView` 不含 `waf`、`RulesView` 列表不出现 `block`/`mock`/`ua~`
- 依赖：T05（`useLatest`、`ConfirmDanger`、`canWrite`）

### T10（P1·文案）去 AI 味逐条执行

- 目标：PRD §7.5 的 16+5 条改完，三条 grep 清零
- 文件：`frontend/src/views/LoginView.vue`、`views/DashboardView.vue`、`views/TrafficView.vue`、`views/PagesView.vue`、`views/CertsView.vue`、`views/BansView.vue`、`views/SettingsView.vue`、`views/ProfileView.vue`、`views/ApiKeysView.vue`、`layouts/AppSidebar.vue`、`layouts/DefaultLayout.vue`、`components/traffic/RequestList.vue`、`views/__tests__/copy.spec.ts`（新）
- 要点：严格按 §3.6 的三张表；§7.6 的三句技术精度保留；空状态文案只能来自 `EmptyState`
- 验收：§3.6 的三条 `grep` 清零 + `copy.spec.ts` 断言渲染文本；与 T06/T08 的改文案同一 PR 合并时，测试同 PR 更新
- 依赖：T06、T08（改的是同一批文件，避免冲突）

### T11（P1）设置页重排 + 控制台路径二次确认

- 目标：PRD P1-4 与 §6 #6、#29
- 文件：`frontend/src/views/SettingsView.vue`、`frontend/src/views/ProfileView.vue`、`frontend/src/api/index.ts`、`frontend/src/views/__tests__/settings.spec.ts`（新）
- 要点：5 组 + 区块内保存 + 底部「保存改动」脏标记浮出；删 `:deep(.n-form-item-label){width:84px !important}`（`SettingsView.vue:359-361`）；改口令只留个人资料；`consolePath` 二次确认 + 保存后给新地址与跳转按钮
- 验收：`grep -n "important" frontend/src/views/SettingsView.vue` 无输出；`GET /api/settings` 的 5 个键都有对应控件；改路径后手动确认不出现整屏 404
- 依赖：T05（`settings` 路由）、T09

### T12（P0/P1 收口）门禁、测试与回归

- 目标：一切可验证的门禁在同一个提交上跑通，并留下可复现的记录
- 文件：`capabilities.yaml`、`backend/tests/api.rs`、`frontend/src/test/mount.ts`、`docs/upgrade/02-architecture.md`（回填本轮实测数字与偏差）
- 要点：
  1. `cargo run --manifest-path xtask/Cargo.toml -- check` 六道闸 6/6
  2. `cargo test --manifest-path backend/Cargo.toml`（75 → 新增约 10 条）
  3. `cd frontend && pnpm test`（30 → 约 50 条）+ `pnpm build`
  4. 复跑 §2 的压测矩阵，回填数字（T01/T02/T03 之后的对比）
  5. 把 §1.2 的每条发现写成三条出路之一：已修（附测试名）/ 进 waiver（`docs/waivers/`）/ 明确写进「本轮不做」（§7）
- 验收：以上 5 条全部有输出截图或命令原文落进 `02-architecture.md` 的附录
- 依赖：T01–T11

### 任务依赖图

```mermaid
graph LR
  T01[T01 挑战闸门+落库] --> T04[T04 后端契约+openapi]
  T02[T02 信任边界] --> T04
  T03[T03 ACME 收紧] --> T04
  T04 --> T05[T05 前端骨架/路由/权限]
  T04 --> T07[T07 建站向导]
  T05 --> T06[T06 首屏+站点列表]
  T05 --> T08[T08 站点作用域]
  T05 --> T09[T09 交互修复]
  T05 --> T11[T11 设置页重排]
  T06 --> T07
  T06 --> T10[T10 文案]
  T08 --> T10
  T09 --> T11
  T07 --> T12[T12 门禁收口]
  T09 --> T12
  T10 --> T12
  T11 --> T12
```

---

## 6. 风险与回滚

| 改动 | 风险 | 回滚方式 |
| --- | --- | --- |
| T01 挑战闸门语义从「一次性」改「窗口内可复用」 | 理论上降低单次令牌的强度（同一 nonce 可在 TTL 内复用） | 保留常量开关：`CHALLENGE_REUSE = true/false`，翻回 false 即恢复原行为；同时把 TTL 从 600s 降到 120s 作为补偿，翻回 600s |
| T01 聚合批量 upsert 改法 | 聚合数值口径若与旧实现不一致，`/api/stats/*` 会漂 | 聚合是「每分钟 + 站点 + 状态码类」的 upsert，用 e2e 的 `stats_series_reports_buckets` 兜；出问题回滚单个 commit（`git revert`），数据追回不依赖格式版本 |
| T02 头净化（新增删除 `forwarded`/`x-real-ip`） | 上游依赖 `X-Real-IP` 做鉴权的部署会受影响（这是修复的目的，但也会让某些「靠伪造头」的租户配置失效） | 全部集中在 `forward` 一个函数 + `upgrade` 一个块，`git revert` 单个 commit 即可恢复；不涉及数据结构 |
| T02 把 `system/info`、`openapi.json` 移入 protected | 外部监控/脚本可能依赖匿名访问 | 两个路由单独一行，回滚只需把它们放回 `public`；`/api/health`、`/_console/health` 不动 |
| T04 允许空上游的站点 | 若某站点没有 redirect 规则且无上游，会从「保存被拒」变成「保存成功但 502」 | 数据面短路返回明确的 `upstream_not_configured`（不是 500）；前端在建站向导里对 C 类型强制附带 redirect 规则；回滚=恢复 `validate_site` 的空值拒绝（但会同时禁用 C 类型） |
| T04 Host 冲突 409 | 已有库里可能存在重复 Host 的历史数据，加载/编辑时会突然报错 | 冲突校验只在 **create/update** 上做，读取路径（`list_sites`）不校验；另补一条迁移期检查：启动时对重复 Host 打 warning 日志，不阻止启动 |
| T08 下线站点列表的编辑弹窗 | 用户习惯被打断 | 保留只读详情入口（PRD 允许「保留为只读详情」）；回滚=把弹窗接回同一个 `SiteFormFields`，字段校验是共用的，回滚成本低 |
| T05 路由改名（`site-settings` 换组件 + 新增 `settings`） | 用户书签 `/sites/0/settings` 会失效 | 双向 redirect 已补（`/sites/0/settings` ↔ `/settings`）；`/:pathMatch(.*)*` 兜底到 `/dashboard` 不变 |
| 入站超时与并发上限（T02/S-08 第 2 条，改 `main.rs` 装配） | 改动监听方式，风险最高 | 单独提交、单独可回滚；回滚后仍有「出向超时 + 隧道超时」生效，退化可接受 |
| T09/T10 改文案 | 已有 8 个 spec 里有依赖文案的断言（PRD §8.2 风险 2） | 改文案与改测试同 PR；回滚整个 PR |
| capabilities/openapi 链 | 少登记一项就全红线 | 每步 `check` 一次（T04 验收），出错只影响门禁不影响运行；回滚 `git revert` 该 commit，注意 `openapi.json` 与 `schema.d.ts` 必须同进同出 |

---

## 7. 本轮不做（明确排除，避免范围蔓延）

1. `POST /api/sites/bootstrap` 原子建站（前端按串行 + 重试实现，§3.7 第 3 条）
2. `tls_listen` 热改 / 「一键 HTTPS」（同意 PRD，做不好会开错端口）
3. ACME 新功能扩展：`cert.acme` 在 a16 已是 implemented（HTTP-01，`capabilities.yaml:575-583`；本文件其他位置若按旧交接文档写了「retired」，以本条为准）。本轮只做 T03 的安全收紧（SSRF、权限、清理、0600），不加自动续期与新流程；向导里 ACME 作为自签之外的可选项（前置条件不满足时置灰并写明原因）
4. 站点排序语义（`store.rs:44` 的 `id DESC`）调整
5. Range / 分块请求、gzip 之外的新编码（br 已有）、HTTP/2（TLS 监听未启用 ALPN）
6. 命令面板（⌘K）、图表 hover 数值、CSV 导出、表格列宽记忆（PRD P2）
7. nft 内核封禁（需要 root 与 `--features nft`，本轮不碰）
8. 规则匹配的整体数据结构重写（本轮只做首段索引，不改 `RuleSet` 形态）
9. 流量明细的批量 insert（本轮只批量化聚合写入；明细按采样率写是设计前提）
10. 前端 UI 库替换、UnoCSS 配置调整、设计令牌体系重构（只允许新增/复用 `tokens.css` 变量）
11. 控制台路径默认值调整（`/_console` 不动，e2e 有 192 处调用依赖，PRD §8.2 风险 3）

---

## 附录 A：本轮审计与压测用到的临时资源

- `/tmp/rp-arch/rp.toml`（见 §2.2）、`/tmp/rp-arch/data`（SQLite + keyring）、`/tmp/rp-arch/files/demosite/index.html`
- `/tmp/rp-arch/upstream{.py,2.py,3.py}`（mock 上游；3 号关了 Nagle）、`/tmp/rp-arch/ssrf_sink.py`（SSRF 探针）
- `/tmp/rp-arch/run.sh`（压测采集）、`rp.log` / `rp2.log`（两次运行日志）
- 探针账号：`watcher`（viewer）、API Key `scout`(admin) / `shadow`(admin, 10 年) / `certbot`(certs:write)
- 仓库侧零改动：`git status` 保持干净（本文档是唯一新增文件）

## 附录 B：审计的最小复现片段

```bash
# 未鉴权信息（S-06）
curl -s http://127.0.0.1:18000/_console/api/system/info
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:18000/_console/api/openapi.json

# 伪造来源 IP（S-03）
curl -s http://127.0.0.1:18000/echo -H 'Host: demo.local' \
     -H 'X-Real-IP: 8.8.8.8' -H 'Forwarded: for=8.8.8.8'

# 挑战 nonce 一次性（S-01）
curl -s http://127.0.0.1:18000/echo -H 'Host: demo.local' | grep -o 'rp_challenge=[0-9a-f]*'
# 取到 nonce 后连打两次，第二次 503

# SSRF（S-05）
curl -X POST .../_console/api/certs/acme -H "authorization: Bearer $CERT_KEY" \
  -d '{"domain":"a.example.com","email":"o@e.com","directoryUrl":"http://127.0.0.1:18099/directory"}'
# 探针日志：HIT /directory

# 落库任务 panic（S-02，需 sample_rate < 1.0）
for i in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:18000/ -H 'Host: 127.0.0.1'; done
grep -m1 "panicked at" rp.log      # src/traffic.rs:247:23

# 同 Host 后建者静默接管（T04 的动机）
# 建两站点 host 相同 → 请求打到后建站点的上游（实测 502，原站点无任何提示）

# 缓存头与安全头（S-07）
curl -i http://127.0.0.1:18000/_console/ | head -8
```
