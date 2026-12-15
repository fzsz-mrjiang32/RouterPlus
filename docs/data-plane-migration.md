# 数据面 Rust 迁移：先测量，再重写

> **历史资料**：本文记录 Nest 时代「预览引擎」阶段的迁移方法与测量数据，其中 `packages/engine` 的规则匹配实现已随 Nest 归档
> （见 `archive/engine`）；当前架构见 [rust-rewrite.md](rust-rewrite.md)。
>
> 本文记录 RouterPlus 数据面从 NestJS 迁到 Rust 的**方法与已落地进展**。
> 结论先给：**不要逐文件翻译 TS**。先量化瓶颈，再按模块重写，并用同一套数据做语义对照。
> 当前状态：`packages/engine` 已能独立转发真实流量（含 HTTPS 上游），规则匹配模块已按
> 数据面思路重写并通过 316×572 组 TS/Rust 语义对照；生产默认仍走 NestJS，可在
> 设置 → 网络与 HTTPS → 「使用预览版引擎」切换。

---

## 1. 先回答两个关键问题

### 1.1 性能问题到底是什么

在写这份文档之前，仓库里**没有任何性能数据**——所以之前所有"性能瓶颈"的判断都是猜测。
这次先把测量补上，结论如下（同机、同规则集、纯匹配、不含转发）：

| 规则数 | TS 匹配耗时 | Rust 匹配耗时 | 差距 |
|---:|---:|---:|---:|
| 10 | 2.2 µs | 0.06 µs | ~36x |
| 100 | 22.6 µs | 0.27 µs | ~84x |
| 1000 | 220 µs | 2.6 µs | ~85x |
| 5000 | 2115 µs | 13.3 µs | ~159x |

换算成"匹配这一段的吞吐"：1000 条规则时 TS 约 **4.5k req/s**，Rust 约 **384k req/s**（单线程）。

这说明：

- **不是"Node 慢"，是"每请求重复做编译和分配"**。TS 的 `isRuleMatch` 对**每条规则**都调用
  `parseMethods`（split + 数组分配）和 `normalizePath`（两次正则替换），再查缓存跑正则。
  1000 条规则 = 每请求上千次字符串分配。Rust 侧这些是**每请求一次**，且匹配期零分配。
- 1000 条规则、1000 rps 时，仅规则匹配就吃掉约 22% 单核；5000 条规则时直接超过 1 核。
  这属于「**规则数量增加后性能明显下降**」，不是单纯的高并发吞吐问题。
- 但**端到端**能提升多少，取决于匹配在整条链路里的占比。代理链路还有 body 缓冲、
  流量落库、审计写盘、上游 RTT——这些没测之前不能承诺"整体快 N 倍"。

> 所以下一步不是继续重写，而是**先给现有链路做 profiling**（见 §6）。
> 已备好的工具：`pnpm bench:rules`（TS 侧）、`pnpm bench:engine`（Rust 侧）。

### 1.2 Rust 重写进度

**C：核心代理引擎已经可以运行**，但只是"预览版数据面"：

| 能力 | 状态 |
|---|---|
| 独立进程 + tokio 多线程 | ✅ |
| HTTP/HTTPS 上游转发（rustls + 连接池） | ✅ 已端到端验证 |
| 规则动作 pass / mock / deny / drop | ✅ 语义与 TS 对齐（见 §4） |
| 不可变规则快照 + 热下发（`POST /rules`） | ✅ |
| 统计（全局 / host / 规则 / 延迟均值） | ✅ |
| 控制面 IPC（`/health` `/stats` `/modules` `/rules` `/upstream`） | ✅ |
| 站点路由 / WAF / 鉴权 / 改写 / 流量落库 | ❌ 仍在 NestJS（预览版边界） |
| 性能测试 | ✅ 规则匹配已基准化；整链路 profiling 待做 |

---

## 2. 为什么不是"逐文件翻译"

逐文件翻译会得到"用 Rust 写的 TypeScript"：同样的线性扫描、同样的每请求分配、
同样的同步阻塞调用，只是换了个运行时。Rust 的收益来自**重新设计数据结构与所有权**：

| TS 现状 | Rust 做法 | 收益来源 |
|---|---|---|
| 每请求每规则 `new RegExp` 缓存查询 | 加载时编译一次，快照内持有 `Regex` | 去掉热路径编译与哈希查找 |
| 每规则 `split(',')` / 正则替换归一化 | 每请求归一化一次，方法编译成位掩码 | 去掉上千次分配 |
| 规则数组线性扫描 | 首段索引 + 字面前后缀预筛 | 候选集从 N 降到同段规则数 |
| `RwLock` 读写规则 | `ArcSwap` 不可变快照 | 读路径无锁、无写者饥饿 |
| 命中 id `String` 复制 | `Arc<str>` 引用计数 | 命中不复制字符串 |
| 规则顺序靠调用方保证 | 快照保序 + 动作优先级选择器 | 语义不变、少一层排序 |

---

## 3. 模块优先级（校准后）

| 模块 | 处理方式 | 优先级 | 理由 |
|---|---|---|---|
| `proxy.middleware` | 独立代理执行引擎 | 最高 | 每请求热路径，body/头部处理全在这 |
| 规则匹配 | **已重写**（`engine/src/rules.rs`） | 最高 | 已量化：1000 条规则 85x |
| `runRewriteSteps` | 请求/响应改写引擎 | 高 | 流式改写可省掉整包缓冲 |
| `traffic` | 异步统计/落库 | 高 | 写放大与锁竞争，需先 profiling |
| `audit` | 批量日志 | 中 | 批量写 + 背压，不是逐条 flush |
| `crawler` / WAF | 独立规则模块 | 中 | 与规则引擎共用匹配基础设施 |
| GraphQL / 管理 API | **保留 NestJS** | 不迁移 | 控制面，无热路径收益 |
| Prisma / SQLite | **保留** | 暂不迁移 | 数据层换语言收益低、风险高 |

---

## 4. 语义保真：这是迁移里最容易翻车的地方

RouterPlus 的规则匹配有一堆**历史兼容口径**，看着像 bug，其实是行为契约：

| 口径 | 说明 |
|---|---|
| 空 `matchPath` = 根路径 | v0.10.1 修过一次：空值曾被当通配，导致根目录规则变成全站拦截 |
| `/*` = 通配所有 | 归一化后等于 `*` |
| `api/*` 不含 `api` 本身 | 等价 `^api/.*$`，`/api` 不命中、`/api/` 归一化后也不命中 |
| 大小写不敏感 | 路径比较与正则都带 `i` |
| `?` = 单字符 | 不是查询串 |
| 多方法 `GET,POST` | 逗号分隔，空值 = 通配 |
| 动作优先级 `drop > block > mock` | 不是"第一条命中就赢" |

因此落地了**双向对照测试**：

1. `scripts/gen-rule-parity.mjs` 用 **TS 实现**跑 316 条规则 × 572 条请求，
   把"命中了哪些规则、最终动作"固化成 `packages/engine/tests/fixtures/rule_parity.json`；
2. `packages/engine/tests/rule_parity.rs` 用 Rust 跑同一份数据，**逐条比对**；
3. 另有一条测试断言"索引路径"与"全量扫描"结果完全一致（优化不许改语义）。

夹具里刻意包含了这些坑：空路径、`/`、`/*`、`/api/*`、`*/health`、`a?c`、`*.js`、
小写方法名、`TRACE`、多方法、中文路径、`//api//v1//`、`redirect`/`rewrite`（应映射为 pass）。

> 回归防线：改规则匹配后跑 `pnpm test:engine`，parity 测试不过就是语义漂移。

---

## 5. 规则引擎实现要点（已落地）

```
packages/engine/src/rules.rs
├── Rule / RuleAction            与 TS 字段对齐；顺序即优先级
├── MethodSpec                   方法位掩码 + 自定义方法回退
├── PathMatcher                  Any / Exact / Prefix / Glob(Regex + 前后缀预筛)
├── CompiledRuleSet              不可变快照：规则 + 首段索引 + fallback 桶 + any 桶
└── MatchOutcome                 命中缓冲跨请求复用（稳态零分配）
```

匹配流程（每请求）：

```
归一化路径（切片裁剪，0 分配）
  → 取首段并在栈上小写（64 字节缓冲，0 分配）
  → 评估 any 桶（`*` 规则）
  → 评估首段桶（`api/*`、`/api/*.js` 等）
  → 评估 fallback 桶（首段不确定的 glob）
  → 动作选择器按 drop > deny > mock 取优先级最高的一条
  → 命中 id 按序写入复用缓冲
```

实测收益（`pnpm bench:engine`，纯匹配）：

| 分布 | 规则数 | 线性扫描 | 索引+预筛 | 加速 |
|---|---:|---:|---:|---:|
| path-scoped（真实配置） | 1000 | 4.6 µs | 2.6 µs | 1.8x |
| path-scoped | 5000 | 29.9 µs | 13.3 µs | 2.3x |
| glob-heavy（WAF 风格） | 1000 | 7.6 µs | 8.2 µs | 1.0x |

**这张表本身就是"不要预设瓶颈"的证据**：全局/中缀通配规则（`*`、`*/health`）必须逐条评估，
索引帮不上忙；真正的收益来自预编译和去分配（对比 TS 的 85x）。如果规则集以 WAF 通配为主，
下一步该做的是"按后缀/关键字建倒排"，而不是继续加索引层。

---

## 6. 渐进迁移路线

| 阶段 | 动作 | 验收标准 |
|---|---|---|
| 0（已完成） | 规则匹配重写 + 双实现对照 + 基准 | parity 全绿；`bench:engine` 可复现 |
| 1（进行中） | 现有链路 profiling：CPU profile + 火焰图，定位 body 缓冲/落库/审计占比 | 给出各阶段耗时占比，决定下一块重写目标 |
| 2 | 改写引擎（请求/响应流式，去掉整包缓冲） | 与大包场景对照，内存峰值下降且行为一致 |
| 3 | 流量统计/落库异步化（批量 + 背压） | 高 rps 下 P99 不随日志量抖动 |
| 4 | 双跑对照：同一请求同时喂两套数据面，比对状态码/响应体/统计 | 差异率 < 0.1%，差异可解释 |
| 5 | 灰度切流：默认 NestJS，按域名/比例切 engine | 出错自动回退，回退可观测 |
| 6 | 全量后清理 `proxy.middleware.ts` 热路径 | 旧路径删除，测试覆盖迁移到 engine |

当前处于阶段 1 的起点：开关与切流已可用（设置页），但**默认关闭**，
且站点路由/WAF/鉴权/改写尚未迁移——这是明确的功能边界，不是 bug。

---

## 7. 复现命令

```bash
# Rust 侧基准（索引 vs 线性，两种规则分布）
pnpm bench:engine

# TS 侧基准（线上行为基准）
pnpm --filter server build && pnpm bench:rules

# 重新生成语义对照夹具（改了 TS 匹配逻辑后必须重跑）
pnpm --filter server build && pnpm gen:rule-parity

# 全部 Rust 测试（含 parity）
pnpm test:engine
```

---

## 8. 整链路 profiling 与已修复的真实瓶颈

> 这一节是"别预设瓶颈"的实证结果。所有数字均为**同机、同一本地上游（1 KB 固定响应）、
> 32 并发、keep-alive**，`packages/engine/examples/loadgen.rs` 采用完整响应体读取口径。
> 客户端与目标争抢同一台 5 核机器，绝对 RPS 偏悲观，**横向对比**才有意义。

### 8.1 端到端基线（同一上游）

| 目标 | RPS | p50 | p95 | 说明 |
|---|---:|---:|---:|---|
| 直连上游 | 78,361 | 384 µs | 576 µs | 天花板 |
| Rust engine（5 条真实规则） | 58,734 | 512 µs | 832 µs | 代理开销 ~23%，统计按实际字节 |
| NestJS（修复前） | 109 | 246 ms | 524 ms | 实验环境，非生产基准 |
| NestJS（修复后） | **434** | **20 ms** | **33 ms** | 提升 ~4x，但仍与 engine 差两个数量级 |

**结论**：不是"Node 慢"这么笼统。Node 数据面慢在**请求链路上的同步 I/O 与每请求重复查询**，
不是 V8 执行速度。engine 的纯转发已经接近直连上限。

### 8.2 Node 数据面：逐层定位到的 4 个真实热点

用分阶段计时（`timingRuleMs`）+ 临时插桩逐段拆解，而不是靠猜：

1. **SQLite Journal 模式**：默认 `journal_mode=delete` + `synchronous=FULL`，
   裸测每条 INSERT 8 ms（125/s）；切 WAL 后 38→105 rps，再切 NORMAL 后裸测 10 万+/s。
   已在 `PrismaService.onModuleInit` 设置 `WAL + NORMAL`（`SQLITE_SYNC_FULL=1` 可恢复）。
2. **Worker / Page 路由每请求查库**：`workerService.matchRoute()` 在**空表**上高并发时
   单次要排 194 ms；`pageService.matchRoute()` 同理。两者已改为 1.5 s TTL + 单飞缓存，
   写操作（upsert/remove/setEnabled）主动失效。
3. **流式响应把落库 `await` 在响应完成路径**：`streamToClient` 里的
   `await trafficService.record(...)` 让 32 个并发请求全部排队等 fsync。
   结果无人使用且已有 `.catch`，改为 fire-and-forget 后 **113→434 rps**。
4. **规则匹配本身**：1000 条规则 220 µs/请求（见 §1.1），已由 Rust 引擎侧解决。

> 排除了假设（避免误判）：DEBUG 日志、geo 查询、爬虫评分、引擎切流判定、
> 上游网络 RTT——逐项 A/B 后对吞吐无实质影响。中途还发现一个**实验陷阱**：
> DB 中残留的站点 `targetHost=www.example.com` 会让"本地上游对照"实际打外网；
> 响应头里的 `cf-ray` 暴露了这一点，修正后数据才可信。

### 8.3 Rust engine：review 指出的 7 项逐条核对

| 问题 | 核对结果 | 处理 |
|---|---|---|
| 每请求全量遍历规则 | **旧代码**；现为不可变快照 + 首段索引 + 字面前后缀预筛 | 已完成（§5） |
| `Arc<RwLock<RuleSet>>` 读锁 | **旧代码**；现为 `ArcSwap` 整体替换，读路径一次原子读 | 已完成 |
| 统计单锁争抢 | **真实问题** | 已改为 16 路分片 `Mutex<HashMap>`，命中 key 走 `get_mut`，零分配 |
| 延迟/字节口径不准 | **真实问题** | 已加 `AccountingBody`：按实际流字节计数，EOF/中断结算完整延迟 |
| 无 p95/p99 | **真实问题** | 已加对数桶直方图（128 µs 内精确，之上误差 ≤12.5%），输出 p50/p95/p99/max |
| 只有 HTTP 上游连接器 | **旧代码**；已用 `hyper-rustls` + webpki 根证书 | 已完成，HTTPS 上游端到端 200 |
| `ModuleRegistry.on_request` 未接主链 | **真实问题** | 启动时固化模块快照到 `EngineState`，规则后/转发前逐个调用，热路径不取锁 |

顺带消除的热路径分配：请求头由克隆改为 `mem::take` 移动；`HeaderName` 本就小写，
hop-by-hop 判断不再 `to_ascii_lowercase()`；`join_url` 一次分配。

### 8.4 仍待处理（按收益排序）

1. Node 侧 p99 仍有秒级长尾：流量日志虽然已异步，但批次提交仍会周期性占用事件循环；
   下一步做**批量队列 + 背压**，而不是继续优化单条 SQL。
2. 规则变更后需点设置页「同步规则」才下发到 engine；应改为规则写操作时自动推送。
3. engine 尚未迁移站点路由/WAF/鉴权/改写；这些数据面能力是 Node 侧剩余开销的大头。
4. 需要双跑对照（同一请求喂两套数据面比对状态码/响应体）才能给出灰度切换的可信度。

### 8.5 复现压测

```bash
# 1) 本地上游（任意 1KB 固定响应服务，端口 18000）
# 2) engine
ENGINE_LISTEN=127.0.0.1:18081 ENGINE_CONTROL=127.0.0.1:19091 \
ENGINE_UPSTREAM=http://127.0.0.1:18000 ./packages/engine/target/release/rpplus-engine

# 3) 压测客户端（url 并发 秒数 预热秒数 [Host头]）
./packages/engine/target/release/examples/loadgen http://127.0.0.1:18081/ 32 5 1
./packages/engine/target/release/examples/loadgen http://127.0.0.1:18090/ 32 5 1 bench.local
```

> 注意：压测客户端把非 2xx 计为失败（`loadgen.rs` 已修正），否则 500 快速失败
> 会被误记为"高吞吐"。这是本次排查中最容易得出错误结论的地方之一。

---

## 9. v2.0.0-a2：Node 侧异步化、路由口径统一与 Workers/Pages 绑定

> 这一轮没有继续重写 Rust 数据面，而是把 Node 侧**剩余的真实阻塞点**清掉，并把
> 「一条路由」的表示收敛到唯一口径。动机来自两个线上可复现的问题：
> 1) Worker 脚本里一次同步重计算会把整个数据面卡住；
> 2) 统计页 Top 路径只有裸 `/api`，多域名下完全无法区分。

### 9.1 Worker 脚本移出主事件循环（worker_threads）

旧实现：`node:vm` 在**主事件循环**执行脚本。`vm` 的 `timeout` 只能中断同步死循环，
但脚本执行本身仍然占用主线程——一次 200ms 的计算会让同进程所有请求排队 200ms。

现在：

```
主线程 WorkerService.run()
  → WorkerThreadPool（常驻 N 个 worker_threads，任务队列 + 兜底超时）
  → worker-runner.js（独立事件循环，vm 沙箱 + 受控 fetch）
  → 回传 { result, logs, flow, kvWrites, kvDeletes }
  → 主线程统一把 KV 变更落库（worker 线程不碰 Prisma）
```

设计取舍：

| 点 | 做法 | 原因 |
|---|---|---|
| 线程模型 | 常驻池 + 队列 | 每请求 spawn 线程要 10–30ms，热路径不可接受 |
| 超时 | 任务级兜底 `timeoutMs + 1s`，超时 terminate 并补位 | `vm` 的 timeout 对 `await new Promise(()=>{})` 无效，只能回收整线程 |
| KV | 线程内内存读写，结束后回传 diff | 避免多线程共享 Prisma 连接池 |
| 队列上限 | `WORKER_QUEUE_MAX`（默认 `size*32`） | 满了直接拒绝并降级放行，绝不无限堆积 |
| 回退 | 构建产物缺失（vitest 跑 src）→ 进程内 vm | 测试/未构建环境行为不变，只是会占用主线程 |

环境变量：`WORKER_POOL_SIZE`（默认 `min(4, CPU-1)`）、`WORKER_QUEUE_MAX`、
`WORKER_RUNNER_PATH`（显式指定 runner）。

### 9.2 统计快照短 TTL + 单飞

`stats()` 会把窗口内**全部**流量行拉进内存聚合。SSE 每 3s 推一帧，每个已登录控制台
各一条连接——多标签页就是多次全表扫描。现在加 2.5s TTL + 单飞：

- TTL 内所有连接共享同一份快照；
- TTL 到期瞬间多个连接同时进来，只让一个去扫库，其余等待同一个 Promise；
- TTL 略小于推送间隔，保证每帧数据仍会前进。

这是「先测量再优化」的延续：**不是 SQL 慢，是同一份数据被重复算了 N 次**。

### 9.3 站点内部路径统一为 `http(s)://host[:port]/path`

新增 `packages/server/src/common/route.ts` 作为唯一口径：

| 能力 | 说明 |
|---|---|
| `formatRoute(scheme, host, path)` | 默认端口省略，非默认端口保留 |
| `parseRouteSpec` / `parseBindingRoute` | 兼容 `https://a.com/api/*`、`a.com/api/*`、`/api/*` |
| `hostMatches` / `hostListMatches` | `*.example.com` 不匹配裸域（与 nginx 一致） |
| `inferScheme` | 只认 `x-forwarded-proto` 与监听端口，**不用上游 TLS 版本冒充入站协议** |

落地：

- `TrafficLog` 新增 `scheme` / `host` 两列（迁移 `20261223000000_v200_route_hosts`），
  落库时统一填充；历史行缺失时统计退化为裸路径，不伪造域名；
- `stats().topPaths` 改为按完整路由聚合，返回 `{ path, route, count }`：
  `path` 继续服务流量页筛选，`route` 供统计页直接展示；
- 前端 `requestUrlParts` 优先读落库的 `scheme`/`host`，修掉「HTTP 入站 + HTTPS 上游
  被显示成 https」的老问题。

### 9.4 Workers / Pages 的 host 绑定

旧模型只有 `route` / `routePrefix`（纯路径），同一 `/api/*` 无法区分域名。现在：

- `Worker` / `Page` 新增 `hosts`（逗号分隔，支持 `*.example.com`，空 = 不限主机）；
- 绑定输入兼容 Cloudflare 风格：`example.com/api/*` 会自动拆成
  `hosts=example.com` + `route=/api/*`；
- 匹配顺序：先 host（空 hosts 直接通过），再路径；多命中时取**最具体**的一条
  （Worker 取最长 route，Page 取最长前缀），避免 `/api/*` 抢走 `/api/admin/*`；
- 代理热路径把真实 `Host` 头传给 `matchRoute`，不再只传路径。

### 9.5 仍待处理（按收益排序）

1. **流量落库批量队列**：单条 INSERT 已异步，但高 rps 下仍是每条一次事务；下一步做
   批量提交 + 背压，目标 P99 不随日志量抖动。
2. **统计预聚合**：TTL 缓存解决重复计算，但单次仍是全窗口扫描；数据量再上一个量级时
   应改为按小时 rollup 表（写入时增量累加），`stats()` 只读 rollup。
3. **Worker KV 快照**：每次运行读一次 `WorkerKv` 全量；KV 写入低频，可加 1s TTL 缓存，
   写操作主动失效。
4. **engine 站点路由**：预览引擎仍只有单一默认上游；多站点转发仍在 NestJS。

### 9.6 验证

```bash
pnpm --filter server build     # 产出 dist/traffic/worker-runner.js
pnpm --filter server test      # 含 route.spec / worker-pool.spec（需先 build 才会真正跑线程池）
pnpm --filter web build
```

---

## 10. v2.0.0-a3：流量查看增强、多引擎框架、规则索引与新手引导

> 这一轮把「查看流量」「切换数据面」「匹配规则」三处高频操作重新打磨，并把
> WAF/GEO、规则改写的能力边界明确下来。核心原则：**行为等价优先、性能收益可量化**。

### 10.1 流量查看：HEX 模式 + 图标操作 + 按需显示 + 源站侧独立

- **HEX 查看模式**：原文弹窗与体查看区都新增 `文本 / HEX` 切换，共用一个 `hexDump()`；二进制默认 HEX，文本默认原文，均可手动切换。
- **图标化操作**：URL 解码 / 复制 / 格式化 / 用草稿重放 / 查看原文 / 下载 改为 AI 聊天工具风格的小图标按钮（title + aria-label 保留可访问性）。
- **按需显示**：没有请求/响应的整块不渲染——丢弃连接没有响应头/响应体时不再出现空块。
- **RAW/JSON 头查看**：RAW = 状态行 + 全部头作为一个完整代码块（`HTTP/1.1 200` / `k: v`）；JSON = 状态码胶囊 `[200]` + 原有 `{}` 展示。
- **源站侧不复用**：`TrafficLog` 新增 `origReqHeaders/origReqBody/origRespHeaders/origRespBody` 四列（迁移 `20261224000000_v200_origin_fields`），代理链路记录「代理→源站」真实请求与「源站→代理」真实响应；「代理到源站」Tab 用独立字段，无记录则隐藏该块，绝不与客户端侧混用。二进制体以 `b64:` 前缀存储并在前端转 hex dump。

### 10.2 多引擎框架（Rust Lite/Balanced/Full + Nest Production）

档位注册表 `common/engine-tiers.ts` 是唯一真相，四档能力逐档递增：

| 档位 | 转发 | 规则动作 | 站点路由/WAF/改写 | Worker | 流量落库 |
|---|---|---|---|---|---|
| Rust [Preview] Lite | ✅ | ✅ | — | — | — |
| Rust [Preview] Balanced | ✅ | ✅ | ✅ | — | ✅ |
| Rust [Preview] Full | ✅ | ✅ | ✅ | ✅ | ✅ |
| Nest [Production] | ✅ | ✅ | ✅ | ✅ | ✅ |

- 配置新增 `engineTier`（迁移 `20261225000000_v200_engine_tier`），与旧 `usePreviewEngine` 双向兼容；
- `ENGINE_TIER` 环境变量传给 Rust 二进制，`config.rs::capabilities()` 按档位返回能力开关；未实现的能力安全降级为透传；
- **端口接管**：切档先停旧进程并等端口释放，再起新进程；**失败回退**：新档位不健康或管理后端自检失败时自动回退上一个可用档位；
- 新增 `switchEngineTier` GraphQL mutation 与设置页档位下拉（展示当前实际运行档位，预览档位有醒目标记）。

> 边界：Rust Balanced/Full 的高阶能力在 a3 里逐项落地，**站点路由已实现（见第 11 章）**；
> WAF / 改写 / Worker / 流量落库仍只有能力开关与健康上报，数据面实现继续逐档补齐；
> 未实现的能力由代理层安全降级回 Nest 内核。生产请用 Nest [Production]。

### 10.3 规则匹配索引（非通配 O(1)）

`common/rule-index.ts` 在规则缓存刷新时把规则分成 exact（无 `*`/`?`）与 glob 两组：exact 按归一化路径建 Map 直接 O(1) 命中，glob 才跑正则。非通配用 Map（O(1)）而非二分（O(log n)）。`rule-index.spec.ts` 逐条对照 `isRuleMatch` 钉住行为等价（含顺序）。

实测（精确路径规则，Node 中位数）：

| 规则数 | 旧 filter | 新 index | 提速 |
|---|---|---|---|
| 100 | 34 µs/req | 0.39 µs/req | ~87× |
| 1000 | 1.31 ms/req | 0.65 µs/req | ~2000× |
| 5000 | 7.05 ms/req | 0.68 µs/req | ~10000× |

### 10.4 WAF / IP GEO 内嵌库

`common/ip-geo.ts` 早已是「ip2region 本地库优先 + 私网直判 + 云端仅盲区兜底 + /24 网段缓存」，本次实测确认 `source=local`（中国/美国 IPv4、IPv6、私网全覆盖），不存在「查不到」问题；WAF 地域规则走同一份 `lookupGeo`，不会因外网超时误判。无需改动。

### 10.5 新手引导

首次进入自动弹出 6 步引导（站点 / 流量 / 规则 / Worker / 引擎 / 设置），可跳过、完成后不再自动弹；「设置 → 关于」可重开。纯前端 localStorage 标记，跨分辨率一致。

### 10.6 验证

```bash
pnpm --filter server build && pnpm --filter server test   # 103 文件 / 1146 通过
pnpm --filter engine test                                  # 31+5+2 通过
pnpm --filter web build                                    # 通过
node scripts/bench-rule-match.mjs                          # 规则匹配基准
```

---

## 11. a3 后续：站点路由闭环 + 仓库动态按时间排序

### 11.1 站点路由（Rust 数据面真实落地）

a3 发布后把「站点路由」从能力开关升级为**数据面真实实现**，Balanced/Full 档位生效，Lite 档位不生效。

**Rust 侧**（`packages/engine/src/sites.rs`）：

- `SiteRouteSet` 不可变快照（`ArcSwap` 整体替换，读路径无锁），控制面 `/sites` 端点热下发；
- 匹配语义逐字对齐 Nest `gateway/site.service.ts` + `common/route.ts`：
  1. 精确域名 → 2. 通配域名（`*.example.com` / `.example.com`，不匹配裸域）→ 3. 兜底站点（无域名）；
  同优先级内 `sourcePath` 更长者优先；`normalizeHost` 去端口/小写/去尾点、IPv6 去方括号。
- 路径重写 `upstreamPathFor`：`/fzsz/a/b` + sourcePath=`/fzsz` + targetPath=`/boeyuLogs` → `/boeyuLogs/a/b`，
  只在目录边界剥离前缀（`/fzsz` 不吞 `/fzsz2`）。
- `EngineState` 注入 `TierCapabilities`：仅 `site_routing=true` 时按站点选上游，否则回落默认上游（Lite 行为不变）。
- `/health` 新增 `sites` 条数与 `siteRouting` 布尔，便于管理后端校验档位能力真的生效。

**控制面侧**（`packages/server/src/engine/site-map.ts` + `engine.service.ts` + `gateway/site.service.ts`）：

- `toEngineSites()` 纯映射（与 `rule-map.ts` 同模式），`EngineService.syncSites()` 纳入 `syncConfig()`；
- **边界**：`upstreamKind=page/folder` 的站点需要本地文件服务，Rust 数据面不支持，映射时过滤掉，
  这类站点留在 nest 稳定档位；只有 url 类型站点下发给 engine。
- `SiteService` 站点写操作（create/update/remove/toggle）后 300ms 去抖自动下发站点路由，
  与规则写操作的同步模式一致，避免"改完站点忘了点同步"。

验证：

- engine 单测 6 个（host 归一/通配/优先级/路径边界/重写）+ 集成测试 2 个（按 Host 选上游、Lite 回落默认）；
- server `site-map.spec.ts` 3 个（映射/端口回退/page-folder 过滤）；
- 运行时冒烟：`ENGINE_TIER=full` → health `siteRouting=true`，下发站点后 `sites=1`；`lite` → `siteRouting=false`。

### 11.2 仓库动态按时间排序

首页「仓库动态」（`composables/useRepoActivity.ts`）旧实现把 release 与 commit 直接拼接
（`[...releases, ...commits]`），导致**所有发布永远堆在提交上面**，与每条动态自带的时间无关。

- 抽取纯函数 `utils/repo-activity.ts::sortByTimeDesc`，按 `at` 倒序混排，无效时间排最后、不改原数组；
- 拉取合并结果与 localStorage 缓存兜底读取都走同一排序（旧缓存的分区顺序也被重新打散）；
- `repo-activity-sort.spec.ts` 3 个测试钉住混排/无效时间/缓存重排语义。

---

## 12. a4：OTA 升级锁库修复 + 浮层侦测修正

### 12.1 OTA 迁移报 `database is locked`（现场事故）

现场（`/opt/cloudctl-lab`）升级卡在第 6 步「应用数据库迁移」：

```
Error: SQLite database error
database is locked
   0: sql_schema_connector::sql_migration_persistence::initialize
   1: schema_core::state::ApplyMigrations
[ota-update] 错误：迁移失败（退出码 1，DATABASE_URL=file:./data/cloudctl.db）
```

**根因**：迁移在第 6 步执行，此时**旧服务进程（`dist/main.js`）仍在运行并持有 SQLite 连接**；
`prisma migrate deploy` 需要排他锁，拿不到就报 `database is locked`。停服务原本要到第 7 步
（重启阶段）才做——顺序反了。

**修复**（`scripts/ota/update.sh`）：

- 新增 `stop_service_before_migrate()`，在第 6 步迁移**之前**调用：
  - 先探测 `pgrep -f 'dist/main.js'`，无进程则直接返回（全新安装/已停服场景零开销）；
  - 有 systemd 单元（`rpplus*`/`routerplus*`/`cloudctl*`/`node-proxy*`）则 `systemctl stop`，否则只发信号；
  - 轮询最多 4s 等进程退出（连接释放），仍未退出才 `SIGKILL`。
- 新增 `restore_service_if_stopped()`，在 `rollback()` 末尾调用：迁移失败回滚后把旧服务拉起来，
  避免"升级失败 + 服务停摆"双杀。systemd 场景 `systemctl start`，手动场景 `start.sh --skip-migrate`。
- 迁移成功则由第 7 步照常重启新服务（其内部本就会 `pkill` + 拉起），无需额外处理。
- 顺带修正 `INSTALL_DIR`：旧实现写死 `/opt/routerplus`，现场装在 `/opt/cloudctl-lab`，
  会导致回滚恢复时 `cd` 到不存在的目录。改为「`ROUTERPLUS_DIR` 环境变量 → 脚本自身位置推断（`../..`）→ `/opt/routerplus`」。
- 测试：`update-script.spec.ts` 新增端到端用例——预置一个占用 `dist/main.js` 命令行的假旧进程，
  假 prisma 在被调用时记录 `pgrep` 结果，断言 `MAIN_ALIVE_AT_MIGRATE=none`（迁移这一刻旧进程已停）。

### 12.2 浮层侦测 MutationObserver 配置覆盖（UI 性能遗留项收尾）

`AppShell.vue` 旧实现对 `document.body` 调了**两次** `observe()`：

```js
observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
observer.observe(document.body, { childList: true });
```

按 DOM 规范，对同一 target 的后一次 `observe` 会**覆盖**前一次 options（不是合并），
所以 attributes 监听实际丢失——body 上 `el-popup-parent--hidden` 的变化感知不到。

- 抽出 `utils/modal-observer.ts`，把唯一配置真相集中为 `MODAL_OBSERVER_INIT`（`attributes` + `childList` 合并，
  `subtree` 恒为 `false`，防止后人"顺手"递归子树导致流量页每次刷新都进回调）；
- `AppShell` 改为单次 `observer.observe(document.body, MODAL_OBSERVER_INIT)`；
- `modal-observer.spec.ts` 2 个用例钉住「不递归子树」「attributes 与 childList 同时开启」两条不变量。

### 12.3 测试稳定性

全量并行跑测试时，`update-script.spec.ts` 的随机端口可能与其它测试文件撞车，
表现为假服务 `/health` 连到别人、升级卡到 90s 超时（`status=null`）。`freePort()` 增加进程内已分配端口去重。

---

## 13. a4 后续：engine 空响应根因修复 + 流量详情/移动端/OTA 源/引导

### 13.1 切换 engine 后"TLS 握手正常但全部空响应 + 流量不入库"（现场根因）

三个现象是**一条因果链**，而非三个独立 bug：

1. **空响应根因**：默认上游 `s.boeyu.com` 证书由**沃通（WoTrus）**签发，Mozilla 2016 年起已
   移除沃通信任。Rust engine 的 `build_client()` 只用 `webpki_roots()`（纯 Mozilla 根），
   HTTPS 上游 TLS 验证**必然失败** → engine 转发返回 502 空 body。
2. **空响应被回写**：`forwardToEngine` 只看"有没有收到响应"，把 502 当 `handled=true`
   直接回写空 body，不降级回 NestJS 内核。
3. **流量不入库**：切流点在 proxy.middleware 所有落库逻辑之前，`handled=true` 直接 `return`，
   完全绕过落库；而 Rust engine 的 traffic_log 能力尚未实现。

**修复**（三层）：

- **engine TLS（`packages/engine/src/proxy.rs`）**：根证书改为「系统 CA + webpki」合并——
  `rustls_native_certs::load_native_certs()` 加载部署机系统根（含私根/沃通），webpki 兜底；
  新增 `ENGINE_INSECURE_TLS=1` 逃生舱（自签/测试上游用，生产勿开）。
  实测：自签上游默认 502（`x-engine-error:1`），加开关后 200 正常转发。
- **失败降级**：`proxy_handler` 在 `handle_request` 出错时加 `x-engine-error:1` 头；
  `forwardToEngine` 检测该头 → `handled=false`，消费完响应体后让 NestJS 内核重发
  （即使 engine TLS 仍失败，流量也能走稳定内核，不空、且落库）。成功时把 respHeaders/respBody
  回填到 `ForwardResult` 供上层落库。
- **engine 路径落库**：切流点 `handled=true` 分支补一条 `trafficService.record`（note=`engine`，
  fire-and-forget），客户端侧头/体完整入库，流量页可见。
- 回归：`engine-forward.spec.ts` 3 用例（失败降级不回写空 body / 成功返回落库载荷 / 444 不误判）。

### 13.2 流量详情"个别请求头/体全消失"

列表行只含精简字段（无头/体），抽屉头/体完全依赖异步 `loadDetail()` → `Object.assign` + `fillDrafts()`。
body 块可见性此前依赖 `drafts`（在 `resetLocalState` 时清空），detail 慢/失败或快速切行竞态时
drafts 一直空 → 四块"全部消失"且无提示。

- body 可见性改用**行原始字段**判定（与 header 一致，解耦 drafts 时序）；
- 四块可见性改为 **computed 映射**一次算全（`blockVisibleMap`），避免模板函数式调用在 detail
  异步到达后响应式追踪不稳导致 v-show 不更新；
- detail 加**缓存**（Map）+ **竞态序号**（`detailSeq`）+ 加载中/失败状态 UI（明示而非静默空白），
  失败时用列表已有字段兜底填草稿并提供"重试"。
- 截图验证：请求头 82 B / 响应头 396 B / 响应体 97 B 均正常显示。

### 13.3 流量详情手机滑动手感

`.el-drawer__body` 加 `-webkit-overflow-scrolling:touch` + `overscroll-behavior:contain` +
`touch-action:pan-y`（隔离滚动链，消除滚动穿透/橡皮筋）；嵌套代码块/表格同样隔离。

### 13.4 OTA 更新源锁定 + 延迟显示

设置页原为手填任意 URL。现锁定为**官方权威源预设**（`packages/server/src/ota/ota-sources.ts`）：
GitHub 官方 + gh-proxy / ghfast / moeyy 国内加速站，全部指向官方仓库 release，且都通过
`isTrustedOtaSource` 白名单校验。新增 GraphQL query `otaSources`，后端并发探测各源
`/version.json` 计时（4s 超时）。设置页「网络与 HTTPS」分类展示源卡片（延迟 ms / 不可达 /
国内加速标签 / 当前高亮），点击一键切换（复用 `updateOtaFullUrl` 校验链），保留自定义地址输入框。
截图实测延迟：GitHub ~28ms、gh-proxy ~53ms、ghfast ~688ms、moeyy 不可达。

### 13.5 新手指引改为登录后出现

`OnboardingGuide` 的 `open` 从 `!readOnboardingDone()` 改为 `auth.authed && internalOpen`
（forceOpen 设置页重开不受限）。截图验证：未登录/登录页不弹，登录后首次进入才弹。

### 13.6 手机端首页排版

`WelcomeView` 新增 640px / 460px 两档媒体查询：hero 图文改上下排列、手机隐藏装饰图、
区块 padding/间距收紧、卡片单列、repo 列表字号下调。截图验证 390px 无拥挤/溢出。
