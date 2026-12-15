# Rust 后端重写：五进程架构 + 封禁体系重构

> 状态：**v2.0.0-b3 起 Rust 五进程是唯一后端**——`scripts/start.sh` 直接由 `rp-bootstrap` 启动，控制台与静态资源经引擎 `/_console` 反代，
> 旧 NestJS 实现已整体归档到 `archive/`（不参与构建与启动）。仍未迁移的模块见第 7 节。
> 版本：`2.4.0`（`rust/Cargo.toml`），构建产物在 `rust/target/release/rp-*`。

## 1. 为什么重写、为什么拆五个进程

旧后端是单个 NestJS 进程：HTTP 代理、控制台 API、静态资源、定时任务全在一条事件循环里。
昨天站点被 DDoS 时 p95 冲到 40000+ms，根因不在某一行代码，而在结构：

| 问题 | 后果 |
|---|---|
| 代理入口和 API 同进程、同事件循环 | 控制台打不开的同时，正常用户的代理请求也一起排队 |
| 每个连接都要走完整中间件链（鉴权、审计、配置查询）才判定是否该拒绝 | 恶意连接的成本≈正常连接，队列一满 p95 指数级恶化 |
| 封禁只落在 HTTP 层（查库/查内存后返回 403） | 攻击流量仍然要经过 accept、TLS、HTTP 解析，CPU 被打满 |
| 封禁只能单个 IP、只能手动 | 段封禁要录 256 条；自动止血完全靠人 |
| 上游没有分层超时 | 慢上游把连接槽占满，拖垮所有人 |

所以这次重写解决三件事：**进程隔离**（数据面与控制面互不拖累）、**分层拦截**（能在越早的层拒绝就越早拒绝）、
**自动止血**（异常行为在秒级触发封禁并下发到内核）。

### 进程划分

```
                      ┌──────────────────────────────────────────┐
   运维/控制台 ─────▶ │ rp-bootstrap  进程编排：拉起/探测/重启/信号 │
                      └──────────────────────────────────────────┘
                          │ 启动顺序（sqlite 必须先就绪）
                          ▼
   ┌──────────────┐  Unix socket RPC   ┌──────────────────────┐
   │ rp-sqlite    │◀──────────────────▶│ rp-engine  (数据面)   │
   │ 唯一写库者    │   ban.changed 事件  │ accept 闸门 / 代理 /   │
   │ WAL + 单actor │───────────────────▶│ 规则 / WAF / 异常检测  │
   └──────────────┘                    └──────────────────────┘
          ▲                                      ▲
          │ RPC                                  │ HTTP /status /metrics
   ┌──────────────┐   HTTP 反代静态   ┌──────────────────────┐
   │ rp-panel     │──────────────────▶│ rp-static            │
   │ REST 控制面   │                   │ 前端产物 / ETag / SPA │
   └──────────────┘                   └──────────────────────┘
```

| 进程 | 职责 | 不做什么 |
|---|---|---|
| `rp-bootstrap` | 拉起子进程、健康探测、崩溃指数退避重启、SIGTERM 转发、`status`/`stop` 子命令 | 不承载业务逻辑 |
| `rp-sqlite` | 唯一持有数据库写入权；单 actor 串行执行 SQL；过期封禁/会话清扫；变更事件广播 | 不处理 HTTP |
| `rp-engine` | 代理数据面：连接层封禁闸门、并发限制、规则、WAF、TLS 终止、回源、异常检测、内核态集合同步、流量采样与指标 | 不写数据库（只发 RPC） |
| `rp-panel` | 控制面 REST API：登录鉴权、一键封禁/段封禁、白名单、站点/规则/WAF CRUD、统计、审计 | 不碰 SQLite 文件，全部走 RPC |
| `rp-static` | 托管 `packages/web/dist`：MIME、ETag/304、SPA 回退、路径穿越防护 | 不做鉴权 |

### 为什么 SQLite 要单独成进程

多进程直接共享 SQLite 文件在写多读少时会出现 `SQLITE_BUSY` 抖动与 WAL checkpoint 竞争，失败模式不可控。
现在写入收敛到一个进程、一个连接、一个 actor 串行执行，其他进程只走 Unix socket RPC：
失败从「偶发锁超时」变成「RPC 报错」，可观测、可重试、可降级。
数据面读封禁**完全不碰数据库**——内存表由事件推送热更新，见第 4 节。

## 2. 进程间通信

Unix socket 上的换行分隔 JSON（`rp-core/src/rpc.rs`），刻意不做框架：

- 请求 `{"id":1,"method":"ban.add","params":{...}}` → 响应 `{"id":1,"ok":true,"result":{...}}`
- 事件 `{"event":"ban.changed","payload":{...}}`（`subscribe` 后服务端单向推送）
- socket 权限 `0600`，位于 `run_dir`（默认 `./run`）

方法分组：`health`；`ban.*`（add/add_many/remove/list/check/sweep/hits）；`whitelist.*`；
`site.*` / `rule.*` / `waf.*` / `cert.*`（list/upsert/delete）；`traffic.flush` / `traffic.log` / `traffic.logs` / `traffic.stats`；
`audit.add` / `audit.list`；`admin.ensure` / `auth.user` / `session.*`。

订阅断开时 engine 自动重连并补一次全量，另有 60 秒定时对账兜底（防漏事件、防内核集合漂移）。

## 3. 配置与数据

配置优先级：环境变量 > `RP_CONFIG` 指定文件 > `rust/rp.json` > `rp.json` > 默认值。
示例见 `rust/rp.example.json`。

关键环境变量：`RP_DATA_DIR`、`RP_RUN_DIR`、`RP_ENGINE_ADDR`、`RP_HTTPS_LISTEN`（TLS 监听，留空不启用）、
`RP_PANEL_ADDR`、`RP_STATIC_ADDR`、`RP_STATIC_ROOT`、`RP_ADMIN_PASSWORD`、`RP_BAN_KERNEL`（0 关闭内核态）、
`RP_BAN_WHITELIST`（逗号分隔 CIDR）、`RP_CACHE_MAX_ENTRIES`、`RP_CACHE_MAX_BODY_BYTES`。

- 数据库：`{data_dir}/routerplus.db`（WAL、`synchronous=NORMAL`、`busy_timeout=5s`）
- 管理员口令：未配置时首次启动生成 9 字节随机口令写入 `{data_dir}/admin-password`（0600）
- 旧库迁移：`sqlite.legacy_db_path` 指向旧 Prisma 库时，首次启动自动导入
  `BannedIp` / `IpMeta(whitelisted)` / `Site` / `WafAccessRule`，兼容整数毫秒与 ISO 文本两种 DateTime 形态，
  导入结果写入 `meta` 表，重复启动不重复导入。

## 4. 封禁体系（本次 DDoS 的核心修复）

### 4.1 五层防线：越早拒绝越便宜

| 层 | 位置 | 命中后 | 成本 |
|---|---|---|---|
| L0 内核态 | nftables `inet rp_ban` 集合，`prerouting` 钩子 | 包在进入协议栈前 `drop`，用户态完全看不到 | ~纳秒，不占连接 |
| L1 连接层 | `serve_proxy` accept 后 | 内存表二分命中 → `drop(stream)`；`status403` 方式回一条最小 403 后关闭 | 一次二分 + 一次 close，**不解析 HTTP** |
| L2 并发限制 | accept 后 | 全局/单 IP 超限 → `set_linger(0)` 立即 RST | 一个原子操作 |
| L3 异常检测 | 请求进入 handler | 窗口阈值触发 → 当场 429 + 异步落库封禁 | 分片计数 |
| L4 规则 / WAF | 路由后 | 403 / 302 / mock | 字符串或正则匹配 |

L1 是「手工封禁生效最快」的一层（毫秒级，无需等内核同步）；L0 是「扛量」的一层——
一旦 nftables 集合里有这个段，攻击包连 accept 都到不了，`/metrics` 里的 `connAccepted` 不增长。

### 4.2 封禁数据结构（`rp-core/src/ipnet.rs`、`ban.rs`）

- 目标三种写法统一解析成 `(start, end, v6)`：`1.2.3.4`、`1.2.3.0/24`、`1.2.3.10-1.2.3.50`（IPv6 同理）。
- IPv4-mapped IPv6（`::ffff:1.2.3.4`）折叠为 IPv4，避免换种写法绕过。
- 构造 `BanTable` 时按起点排序并合并重叠/相邻区间；重叠时保留「更晚过期（永久优先）」的那条。
- 查询是一次二分：`partition_point(|r| r.start <= ip) - 1` 再看 `ip <= r.end`，O(log n)，读路径无锁（`ArcSwap` 整体替换）。
- 区间封禁写入内核前会拆成严格对齐的最小 CIDR 集合（`to_cidrs`），例如 `1.2.3.10-1.2.3.13` → `/31` + `/31`。

### 4.3 一键封禁的完整链路

```
面板 POST /api/bans
  → rp-panel 组装 RPC ban.add（含 reason/ttl/method/kernel/created_by）
  → rp-sqlite 校验（白名单重叠拒绝、自动封禁跳过内网）+ UPSERT（同目标重复封禁=续期）+ 写审计
  → 广播 ban.changed
  → rp-engine 收到事件：重拉 ban.list → 重建 BanTable（ArcSwap 换指针）
                          → 与已下发集合算差集 → nft add/delete element（仅变更部分）
  → 数据面下一次 accept 即命中（毫秒级）
```

请求体支持四种形态，都在同一个接口里：

| 形态 | 示例 |
|---|---|
| 单 IP | `{"target":"1.2.3.4","ttl_secs":3600}` |
| 段封禁（CIDR 快捷） | `{"target":"1.2.3.4","prefix":24}` 或 `{"target":"1.2.3.0/24"}` |
| 区间封禁 | `{"start":"1.2.3.10","end":"1.2.3.50"}` |
| 批量 | `{"targets":["1.2.3.4","5.6.7.0/24"]}`（部分失败会逐条回报） |

- `ttl_secs: 0` = 永久；缺省 = `ban.default_ttl_secs`；超过 `max_ttl_secs` 会被夹到上限。
- `method`: `drop`（丢连接，默认）或 `status403`（回 403，便于排查）。
- 解封：`DELETE /api/bans?id=...` 或 `DELETE /api/bans?target=...`（`/` 用 URL 编码），同样走事件广播。
- 过期由 sqlite 每 `sweep_interval_secs`（默认 10s）清扫并广播，engine 从内核集合移除。

### 4.4 内核态封禁（`rp-core/src/kernel.rs`）

- 启动时幂等初始化：`table inet rp_ban` → 两个 interval 集合 `v4`/`v6`（`flags interval, auto-merge`）→
  `chain input`（`type filter hook prerouting priority -150; policy accept;`）→ 两条 `ip saddr @v4 drop` / `ip6 saddr @v6 drop`。
- **用户态永远是权威**：`nft` 不存在、无 `CAP_NET_ADMIN`、内核不支持时，`setup` 失败会置降级闩锁（`failed` 原子位），
  之后不再重试也不刷日志；封禁依然由 L1 内存表拦截，只是少了 L0 那一层。
- 只做差集同步，不每次 flush 重写；`add_many`/`remove_many` 按 v4/v6 分批一次调用。
- 过期不依赖 nft 元素 `timeout`（老内核 `interval + timeout` 行为不一致），统一由 sqlite 清扫 + 差集删除驱动。

### 4.5 行为异常自动封禁（`rp-engine/src/anomaly.rs`）

三类信号，同一窗口（默认 60s）内分别计数：

| 信号 | 默认阈值 | 来源标记 |
|---|---|---|
| 上游 404 响应 | 50 次/窗口 | `behavior` |
| WAF 拦截 | 20 次/窗口 | `waf` |
| 请求总数（刷量兜底） | 600 次/窗口 | `behavior` |

- 触发后当场拒绝本次请求（限速用 429），并异步 `ban.add`（`created_by=engine`，时长 `anomaly.ban_secs` 默认 600s）。
- 冷却期内（`banned_until`）继续计数但不再重复触发，避免每个请求都打一次 RPC。
- **内存安全是硬约束**：攻击者可伪造任意源 IP，无界 `HashMap` 十万条就能打爆进程。因此：
  64 分片各一把锁；每分片容量 = `max_tracked_ips / 64`（下限 16）；超限先清过期桶，仍超限丢到 90% 水位。
  丢桶只会让那个 IP「不被自动封禁」，不会误封别人——降级方向是刻意选的。
- 自动封禁只接受单个 IP，且 sqlite 侧会拒绝内网/环回/白名单地址（`is_protected_ip` + 白名单表），
  避免攻击者伪造内网源地址让我们把内网段封了。
- 手动封禁允许封内网（内网攻击源、运维封段是真实需求），但不能与白名单重叠；
  白名单优先于封禁表；**环回永远放行**（防止把本机管理面锁死）。

### 4.6 数据面流水线与超时/并发参数

```
accept → L1 封禁闸门 → L2 并发闸门 → HTTP 解析 → L3 限速/异常 → 站点匹配 → 规则 → WAF
       → 回源（首字节预算）→ 流式回传（空闲超时）→ 指标 + 分钟级流量聚合
```

| 参数 | 默认 | 作用 |
|---|---|---|
| `engine.max_connections` | 8192 | 全局并发连接上限，超限立即 RST，防 accept 队列堆积 |
| `engine.max_connections_per_ip` | 128 | 单 IP 并发上限，防单源独占连接槽 |
| `engine.upstream_connect_timeout_ms` | 3000 | 连接上游预算（当前与首字节合并计时） |
| `engine.upstream_header_timeout_ms` | 10000 | 连接 + 上游首字节总预算，超时回 504 |
| `engine.upstream_idle_timeout_ms` | 30000 | 响应体空闲超时（流式逐块计时），超时断流 |
| HTTP 头部读取超时 | 10s | 防 slowloris 占连接 |

并发限制器同样是分片 + 定容：表满时放弃「跟踪新 IP」而不是拒绝服务（只受全局上限约束），
避免伪造源地址把跟踪表打满后误伤正常用户。

## 4.5 TLS 终止与证书

数据面新增可选 HTTPS 入口（`engine.https_listen`，留空 = 不启用，默认值即留空）。
证书由面板管理、存 sqlite、通过事件热加载到引擎，全程不需要重启进程。

- **证书来源**：面板 `POST /api/certs` 生成自签证书（ECDSA P-256，默认 90 天，`days` 可调 1~3650）；
  `POST /api/certs/upload` 上传已有 PEM 证书链 + 私钥。两条路径都先做
  「PEM 可解析 + 私钥受支持 + 证书与私钥匹配（`CertifiedKey::keys_match`）」校验，失败不写库。
- **存储与保密**：`certificate` 表（`rp-sqlite`）；私钥只在 sqlite ↔ engine 的 Unix socket 内流转，
  面板 `GET /api/certs` 一律剔除 `keyPem`。
- **SNI 选择**：精确匹配 → 单层通配（`*.example.com` 只匹配 `a.example.com`，不匹配 `a.b.example.com`）
  → 兜底（`domain` 为 `*` 的默认证书；全库只有一张证书时直接用它）。多证书且无兜底时，未知 SNI 握手失败。
- **握手前闸门**：HTTPS accept 后**先**过 L1 封禁表与 L2 并发限制，再进 TLS 握手，且握手有超时
  （`engine.tls_handshake_timeout_ms`，默认 10s）。被封禁的源拿不到握手机会：
  `/metrics` 里 `connDroppedBanned` 增长而 `tlsHandshakes` 不增长，`tlsHandshakeFailed` 也不增长
  （它不是握手失败，是被闸门提前拦掉）。
- **协议**：ALPN 只声明 `http/1.1`（数据面仍是 http1 解析），支持 TLS 1.2 / 1.3。
- **热更新**：证书写入/删除触发 `config.changed`（`kind=cert`），引擎重建 `ArcSwap<CertStore>`，
  下一次握手即用新证书；过期或校验失败的记录在构建时跳过并写告警日志。
- **未做**：ACME 自动签发/续期、OCSP stapling、按路径/端口的证书区分、客户端证书校验。
  到期不会自动续期，只能手动重新签发或上传。

## 4.7 流量明细与封禁命中回写

分钟聚合（`traffic_minute`）继续服务看板；新增逐请求明细走独立通道，避免把聚合写放大：

- **采样**：`engine.traffic_log_sample_rate`（0~1，默认 0.01 即 1%，`RP_TRAFFIC_LOG_SAMPLE_RATE` 可覆盖），
  0 = 完全不采。引擎内有界队列（单次 flush 上限 ×4，超出丢最旧），采集在锁外判定，不拖慢热路径。
- **字段**：`ts` / `ip` / `method` / `host` / `path` / `query` / `status` / `bytesIn` / `bytesOut` /
  `durationMs` / `siteId` / `blocked` / `ua`；超长字段截断（path/query 1024、ua 512、host 255）。
- **落库**：每 5 秒与聚合一起 flush，`traffic.log` 单批硬上限 1000 条；sqlite `traffic_log` 表按
  `ts` / `(ip,ts)` / `(status,ts)` 建索引，`ban.sweep` 顺带按 `sqlite.traffic_log_retention_days`
  （默认 7 天，`RP_TRAFFIC_LOG_RETENTION_DAYS` 可覆盖，0 = 不清理）清理。
- **查询**：`traffic.logs` 支持 minutes / ip（模糊）/ siteId / status / blocked / keyword（path|query|host）
  + limit/offset（上限 500），返回 `{items, total, limit, offset}`；面板 `GET /api/stats/logs`。
- **封禁命中**：`BanEntry.hits` 本来在内存计数，现在每 5 秒由 `ban.hits` 批量回写到 `ban.hits` 列，
  面板封禁列表能直接看到「这条封禁拦了多少」。区间合并后多条重叠封禁的命中归到保留的那条，是近似值。

## 4.8 全量业务迁移（进行中）

旧 NestJS 的 33 个 Prisma 模型已在 `rp-sqlite` 全部建表（`SCHEMA` + `migrate()` 老库补列），
并通过 `json_crud` 的声明式表规格提供 `<域>.list/get/upsert/delete/count` 通用 RPC。
站点 / 规则已改用完整字段规格，字段与旧 Prisma 对齐。

`rp-panel` 新增 `POST /graphql` 兼容层：解析前端 GraphQL 文档 + 变量，按顶层字段映射到 Rust RPC，
再按 selection set 投影返回；覆盖控制台当前使用的查询/变更（站点、规则、封禁、WAF、证书、流量、
审计、会话、API Key、用户策略、缓存、集群、Worker、DNS 等）。当前 `schema.gql` 的 Query / Mutation 字段**全部有解析分支**；其中 ACME 签发、DNS 服务商 API、
插件市场、配置导入导出/备份、回放等外部集成暂时返回安全占位值（`ok/payload=""`），
真实逻辑待接，调用不会因 404/未知字段中断控制台。

## 4.9 CDN 响应缓存（数据面）

旧 NestJS 的 CDN 一期/二期（规则化键、Vary、SWR、统计、手动清除）已迁入 `rp-engine`，
语义与 `packages/server/src/proxy/response-cache.ts` / `cache-key.ts` 对齐，模块在 `rp-engine/src/cache.rs`：

- **资格判定（安全底线）**：只有站点 `cacheEnabled=true` 才进入；仅匿名 `GET`，带 `Authorization` / `Cookie` /
  `Proxy-Authorization` 或 `Cache-Control: no-store|no-cache`、`Pragma: no-cache` 一律绕过；响应仅 `200`，
  带 `Set-Cookie`、流式 `content-type`、不可放宽的 `Vary` 不缓存；规则只覆盖键/TTL/Vary 策略，不放宽资格。
- **键与规则**：默认 `siteId|METHOD|path[?query]`；命中 `cache_rule`（`priority` 最大，同优先级 `createdAt` 早者优先）
  时按 `queryMode`（`all` / `ignore` / `allowlist` 排序保留）生成键；`varyMode=accept-language` 仅在 `Vary`
  恰好只含 `accept-language` 时缓存并把主语言标签纳入键。规则落库前做默认值与范围归一（TTL 1..86400、stale 0..3600）。
- **写入与 SWR**：回源响应边流式回传边收集副本（不缓冲后再发），收满 `content-length` 或流结束时写回，
  超限/出错/超时丢弃；`staleSeconds` 过期后宽限期内命中回 `x-cache: STALE` 并删除条目，下一次必然回源。
- **容量与统计**：`engine.cache_max_entries`（默认 200）+ `engine.cache_max_body_bytes`（默认 512KB）有界，
  超限 LRU 淘汰并计 `evictions`；统计仅内存（`hits/misses/evictions/currentEntries/currentBytes/staleHits`）。
- **热更新**：`cacheRule.upsert/delete` 由 sqlite 广播 `config.changed`（`kind=cacheRule`），引擎重载规则表，无需重启。
- **接口**：引擎管理面 `GET /cache/stats`、`GET /cache/entries`、`POST /cache/purge`（url 子串 / siteId 前缀 / 全量）；
  面板 GraphQL `cdnStats` / `cacheEntries` / `purgeCache` 直连引擎，`saveCacheRule` / `deleteCacheRule` 真实落库并返回规则列表。

## 5. 指标与可观测

- `GET 127.0.0.1:9090/health`：存活、封禁段数、内核态是否生效、活跃连接数、已加载证书数、HTTPS 监听地址
- `GET 127.0.0.1:9090/metrics`：请求数、WAF/规则拦截数、限速数、自动封禁数、上游错误/超时、
  `connAccepted` / `connDroppedBanned` / `connRejectedLimit`、`tlsHandshakes` / `tlsHandshakeFailed`、
  `cacheHits` / `cacheStaleHits` / `cacheMisses`、2xx/3xx/4xx/5xx、延迟 `avg/p50/p95/p99`
- `GET 127.0.0.1:9090/cache/stats`、`/cache/entries?limit=`、`POST /cache/purge`：缓存统计、条目预览与手动清除
- `GET 127.0.0.1:9090/bans`：封禁表代数、段数、白名单数、内核失败次数、丢连接计数
- `GET 127.0.0.1:9090/status`：上述指标 + 封禁/异常检测配置 + 站点/规则/WAF 计数 + TLS 证书摘要（不含私钥）
- 延迟用 24 个 2 的幂桶的原子直方图（无锁、固定内存），p95 返回所在桶上界——足够判断尾延迟量级，
  这也是这次 DDoS 复盘里最需要的那个数。
- 面板 `GET /api/stats/overview` 合并流量（分钟级聚合）与 engine 实时指标。

## 6. 验证

- `cargo test --workspace`：**101 项全通过**
  - `rp-core` 31：CIDR/区间解析、区间拆 CIDR、v4-mapped 折叠、合并与二分、白名单优先、受保护地址、RPC 往返+订阅、内核降级；
    TLS 8 项：自签生成与解析往返、非法域名/有效期拒绝、密钥不匹配拒绝、坏 PEM 拒绝、
    SNI 精确/单层通配/兜底、单证书默认兜底、过期与损坏记录跳过、重名保留先加载者
  - `rp-sqlite` 31：封禁增删查、去重续期、永久封禁、TTL 夹取、白名单重叠拒绝、自动封禁校验、批量部分失败、
    过期清扫、事件广播、流量累加、站点/规则/WAF CRUD、审计与会话、旧库导入；
    证书 4 项：增删查与事件、同域名原地覆盖、非法/不匹配 PEM 不写库、`*` 默认证书兜底；
    明细 3 项：写入与多维筛选/分页、封禁命中回写、按保留天数清理；
    缓存规则归一化与 `config.changed` 广播 1 项
  - `rp-engine` 36：404/WAF/速率三类触发、冷却、窗口滚动、内存定容、WAF 四类匹配与非法规则、站点/规则匹配、
    并发限制、流量聚合与采样定容、延迟分位、上游地址解析；
    TLS 端到端 4 项（真实 TCP + 握手 + HTTP 代理）：握手并反代成功、多证书未知 SNI 拒绝、封禁源握手前被丢弃、证书热加载；
    缓存 8 项单测（规则优先级/作用域、三种查询策略键、Vary 语言键、凭证与 no-store、响应资格、LRU/过期/stale/容量、三种清除）
    + 2 项端到端（命中/绕过/POST/Set-Cookie/站点开关/管理端点；Vary 分语言键、strict 不缓存、allowlist、SWR 只回一次）
  - `rp-static` 2：路径穿越防护、MIME
- `rust/scripts/e2e.sh`：15 步断言全通过（含新增 CDN 缓存步骤：首次回源 → `x-cache: HIT` → 凭证绕过 →
  GraphQL `cdnStats` / `saveCacheRule` / `purgeCache`）
- Release 构建：5 个二进制合计约 31 MB（engine 9.2M、sqlite 7.0M、panel 6.7M、static 4.1M、bootstrap 3.7M；TLS 引入 rustls-pemfile / rcgen / x509-parser 后略有增长）

## 7. 未迁移清单（与旧后端的差异）

本次优先落地的是「DDoS 止血 + 数据面 + 封禁 + 基础控制面」。以下旧后端能力仍在 `packages/server`，
Rust 侧未实现或只做了最小形态，**两套后端当前是并行的，不要指望 Rust 侧已覆盖全部业务**：

| 模块 | Rust 状态 | 说明 |
|---|---|---|
| 反向代理 / 站点 / 重写规则 / WAF / 白名单 / 审计 / 会话 | ✅ 已迁移（简化版） | 规则只支持前缀+方法匹配与 block/redirect/mock/proxy 改写 |
| 封禁体系（含段封禁、内核态、行为异常、WAF 联动） | ✅ 新实现，能力超过旧版 | 见第 4 节 |
| 流量统计 | ✅ 分钟聚合 + 逐请求明细采样落库 | 明细按采样率写入（默认 1%），可按 IP/站点/状态/关键字筛选；控制台明细页 + 采样率可视化配置已完成 |
| 控制台前端对接 | ✅ 已切换 | `/graphql` + `/auth/login` cookie + signKey 兼容，前端构建产物无需改动；`pnpm start` 默认 Rust 五进程 |
| 缓存 / CDN 规则 / SWR / Vary | ✅ 已迁移（数据面） | 站点级 + 规则化键 / 查询策略 / accept-language Vary / SWR / 统计 / 手动清除；见 4.9 |
| 集群 master/slave、增量同步、节点聚合 | ❌ 未迁移 | |
| WebSocket 代理、帧级观测、WS 规则 | ❌ 未迁移 | |
| 证书 / ACME / TLS 终止 | ✅ 已迁移 | TLS 终止 + 自签/上传证书 + SNI 热加载（见 4.5）+ ACME v2 自动签发/续期（HTTP-01/DNS-01 材料，协议核心可离线 mock 验证） |
| Worker / 插件 / 回放 / 设备身份 / 地域库 / 策略模板 | ❌ 未迁移 | |
| OTA 发版与自更新（运行端） | ✅ 已对齐 Rust | deploy.sh / update.sh 以 `detect_run_mode` 切换进程判据（旧 `dist/main.js` ↔ Rust 五进程）、启动入口（`start.sh` ↔ `start-rust.sh`）、健康端点（`/api/health` 返回产品版本）；Rust 包跳过 prisma migrate，由 rp-sqlite 启动时自迁移 |
| 多用户 / API Key / 用户策略 / 登录限流 | ❌ 未迁移 | 目前单管理员 + 会话表 |

## 8. 部署

```bash
cd rust && cargo build --release
# 二进制：target/release/rp-{bootstrap,sqlite,engine,panel,static}
cp rp.example.json rp.json   # 按需修改端口/目录
./target/release/rp-bootstrap run     # 前台；systemd 用 Type=simple
./target/release/rp-bootstrap status  # 查看四个子进程状态
./target/release/rp-bootstrap stop
```

- 内核态封禁需要 `CAP_NET_ADMIN`（root 或 `AmbientCapabilities=CAP_NET_ADMIN`）；没有也能跑，只是少了 L0。
- 首次启动看 `{data_dir}/admin-password` 里的初始口令，或直接设 `RP_ADMIN_PASSWORD`。
- 旧数据迁移：在 `rp.json` 里设 `"sqlite": {"legacy_db_path": ".../packages/server/prisma/dev.db"}`，首次启动自动导入。

systemd 单元示例：

```ini
[Unit]
Description=RouterPlus Rust backend
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/routerplus
Environment=RP_CONFIG=/opt/routerplus/rp.json
ExecStart=/opt/routerplus/bin/rp-bootstrap run
KillMode=control-group
Restart=on-failure
RestartSec=2
AmbientCapabilities=CAP_NET_ADMIN
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

## 9. 后续计划

1. ~~面板 GraphQL 兼容层~~、~~控制台默认入口切到 Rust 面板~~、~~外部集成占位真实化~~、~~ACME 自动签发与续期~~、~~流量明细页与采样率配置~~ 均已完成（见 4.8 / b2 更新说明）。
2. ~~运行端 OTA 对齐 Rust~~ 已完成（b3）：`detect_run_mode` 统一进程判据/启动入口/健康端点/迁移策略；deploy.sh 改 dpkg 风格 TUI（whiptail/dialog）+ 下载进度条，版本选择置顶最新正式版与测试版。剩余：公网 CA 真机签发复核、DNS 服务商 API 接入。
3. ~~迁移缓存/CDN~~ 已完成（4.9）；继续迁移 WebSocket、集群两块（旧版二期成果），并复用本次的封禁闸门与并发模型。
