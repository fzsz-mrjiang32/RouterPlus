# 设计稿：WebSocket 规则

> 状态：**一期已实现（v2.0.0-a14）**；**二期部分落地（v2.0.0-b2）**：`protocol=websocket` 条件字段、帧级可观测（帧数/字节/opcode 分布）已实现；帧级 mock 与 WS 专属流量落库仍未做。以下为设计原文，实现差异见文末「实现说明」。

## 现状

- 每个监听端口是 `http.Server` / `https.Server`，注册了 `server.on('upgrade', ...)`。
- `handleUpgrade(port, req, socket)` 解析站点后直接断开，没有任何帧代理。
- 站点实体有 `blockWebsocket` 字段，作为"是否显式拒绝 WS"的策略标记。

## 目标

让现有规则引擎的动作能作用于 WebSocket 升级请求：

| 动作 | WS 语义 |
|---|---|
| 透传（passthrough / pass） | 把升级请求与后续帧双向转发到上游 WS 服务 |
| Workers mock | 由 Worker 脚本接管握手，返回自定义响应或伪造首帧后关闭 |
| 命中改写（rewrite） | 改写升级请求的 URL / 头（如 `Sec-WebSocket-Protocol`、`Authorization`）后再转发 |
| block / deny | 升级阶段返回 403，不建立连接 |
| drop | 直接断开 socket（现有行为） |
| redirect | 返回 301/302 + `Location`，客户端连到新地址 |

## 规则匹配复用

升级请求本质是一条带 `Upgrade: websocket` 的 GET，规则 DSL 完全适用：

- 复用 `resolveSite(port, host, path)` 得到站点与适用规则；
- 复用 `isRuleMatch` 的条件求值（`method/path/query/header/user/clientIp`）——`header.upgrade = websocket` 可作为条件；
- 按 `priority` 首条命中即生效，动作优先级同样 `drop > redirect > deny > mock`。

因此**不需要新规则表**，只需在 `handleUpgrade` 里接一次规则判定，然后按动作分派。新增 `protocol: websocket` 条件字段让规则可专门作用于 WS（可选，也能用 `header.upgrade` 表达）。

## 帧代理设计

透传 / 改写动作需要真正的双向帧转发：

```
client ──upgrade+改写头──> upstream WS
client <──101 Switching Protocols── upstream
client <──────── raw frames ────────> upstream   (纯字节透传，不解析帧内容)
```

- 用 `node:http` 的 `request({ headers })` 发起上游升级，拿到 `HTTP/1.1 101` 与 `upgrade` 事件后拿到上游 socket。
- 建立两路 `socket.pipe()`（client↔upstream），做 TCP 级字节透传——**不解析 WebSocket 帧**，避免处理分片 / 掩码 / ping-pong 的复杂度，也保证二进制帧零损。
- 升级失败（上游非 101）时按状态码回写客户端并断开。
- 连接生命周期：任一方 `close`/`error` 时销毁对端；`handleUpgrade` 里做好 sockets 集合管理，进程退出时统一清理。

## Workers mock 的边界

WS 场景下"mock"有两种语义，需明确选一种（评审点）：

1. **握手期 mock**：Worker 在 `request` 钩子返回一个响应（status + headers + body），直接作为升级请求的 HTTP 响应返回，不建立 WS 连接。适合"伪造握手失败"或"返回一个 JSON 提示"。
2. **帧级 mock**：建立 WS 连接后由 Worker 处理帧并回帧——需要解析帧协议并暴露 WS API 给脚本沙箱，工作量大得多。

**建议一期只做 1（握手期 mock）**，复用现有 Worker `request(flow)` 钩子与受控执行，把 WS 升级当普通请求处理。帧级 mock 列为二期。

## 与引擎档位的关系

- NestJS 数据面：按上述方案实现，全部动作可用。
- Rust 预览数据面：当前完全没有 WS 支持，且 `computeDataPlaneBlockers()` 已有"无 WS → 回退"的先例（`blockWebsocket`）。新增 `websocket` 能力位，任何 WS 升级请求由 NestJS 处理，不走 Rust 数据面。
- 因此 WS 规则与 Rust engine 不冲突：WS 请求天然回退稳定内核。

## 安全风险与验证点

- **只透传不解析帧**意味着无法在帧级做内容过滤（这是有意的边界，需在 UI/文档说明，避免用户误以为能改写帧内容）。
- 升级请求的头改写不能注入非法头（换行 / 保留头），复用现有头校验。
- WS 长连接不进流量落库的"响应体"字段（无自然结束点），只记录升级请求本身（握手）与持续时间。
- 恶意客户端长时间挂连：设置空闲超时（`RP_WS_IDLE_TIMEOUT`），超时断开。
- 需要回归测试：透传双向字节一致、deny 返回 403、drop 断开、redirect 状态码、改写头生效、上游失败回写、空闲超时。

## 分期

1. 一期：passthrough（透传 + 头改写）、block/deny/drop/redirect、握手期 Workers mock、规则条件 `protocol=websocket`。
2. 二期：帧级 mock、帧级可观测（消息数/字节数）、WS 专属流量记录。

---

## 实现说明（v2.0.0-a14 一期）

- **规则判定**：`src/proxy/ws-rules.service.ts` 复用 `RulesService.matchAll('GET', path, siteId)` + 条件 DSL（`evalCondition`，subject 注入 `upgrade=websocket` 头），按动作优先级 `drop > redirect > deny/block > mock > rewrite/passthrough` 选一条（`pickWsAction` 纯函数）。
- **动作分派**：`ListenerManager.handleUpgrade()` 不再一律断开——站点 `blockWebsocket=true` 优先 403；规则动作分别为 403（deny/block）、断开（drop）、301/302/307/308（redirect）、握手期响应（mock）、透传（pass/passthrough）。
- **帧透传**：`src/proxy/ws-proxy.ts` 用 `http(s).request` 发起上游升级，收到 101 后双向 `socket.pipe()` 做 TCP 级字节透传（**不解析帧**，与设计中"不解析帧"的边界一致）；上游非 101 回写状态码；任一方 close/error 销毁对端；空闲超时 `RP_WS_IDLE_TIMEOUT`（默认 120s）。
- **上游来源**：规则 `passthroughUrl` 可指定完整 `ws(s)://` 上游；否则用站点 `target`（http→ws）+ targetPath。
- **安全**：升级头经 `sanitizeUpgradeHeaders` 去掉逐跳头；所有回写响应头的 CRLF 注入值被丢弃（有回归测试）。头改写当前复用规则字段（passthroughUrl/redirectTo），细粒度 `Sec-WebSocket-Protocol`/`Authorization` 改写沿用规则条件与改写字段，无新增独立 WS 头编辑 UI。
- **引擎关系**：WS 请求由 NestJS `handleUpgrade` 处理，天然不走 Rust 数据面（ Rust 无 WS 支持），无需新增回退位。
- **降级**：`WsRuleService` 是可选依赖（`@Optional()`），测试夹具未注册时回退"一律断开"原行为，零回归。
- **未实现**：帧级 mock（Worker 处理帧）、帧级可观测（消息数/字节数）、WS 专属流量记录、独立的 `protocol=websocket` 条件字段（当前用 `header.upgrade=websocket` 表达）——均列二期。

---

## 实现说明（v2.0.0-b2 二期）

### 1. `protocol` 条件字段

- 条件 DSL 新增根字段 `protocol`（`PLAIN_ROOTS`），取值 `http | websocket`，缺省按 `http` 处理（旧规则不受影响）。
- `CondSubject.protocol` 可选；`WsRuleService.decide` 注入 `protocol: 'websocket'`，于是规则里可以直接写 `protocol = websocket`，不必再靠 `reqHeader.upgrade = websocket` 绕。
- 原有 `reqHeader.upgrade` 写法继续有效（有测试覆盖两者共存）。

### 2. 帧级可观测

一期「只透传不解析帧」意味着连接建立后完全是黑盒。二期补观测，但**不改透传语义**：

- `src/proxy/ws-frames.ts`：`WsFrameTap` 只读帧头（2~14 字节），解析 opcode 与 payload 长度后直接 `skip` 掉负载，**不缓冲、不改写、不重排**。内存占用恒定为 14 字节帧头缓冲。
- 挂在 `tunnelUpgrade` 的 `tap` 参数上：`clientSocket.on('data')` / `socket.on('data')` 两个**旁挂监听器**，`pipe()` 原样保留。所以即使解析器出错，最坏也只是统计数字不对，不会破坏连接。
- 上游 101 后紧跟的 `head` 字节也计入 u2c。
- 统计：`frames / bytes / payloadBytes / byOpcode{text,binary,ping,pong,close,continuation}`；跨 chunk 分片、多帧同 chunk、126/127 扩展长度、掩码帧都有测试。

**`src/proxy/ws-stats.service.ts`（WsStatsService）**：

- 只存内存不落库（长连接逐条落库会给 SQLite 写放大），与 CDN 统计同一定位；
- 记录各动作次数（denied / dropped / redirected / mocked / tunneled / blocked）、active 连接数、帧与字节累计、opcode 分布；
- 最近 50 条连接环形缓冲（`at/siteId/host/path/outcome/durationMs/frames/bytes`）。
- GraphQL：`wsStats`（聚合）与 `wsConnections(limit)`（最近连接，最新在前）。
- 透传连接的 `openTunnel()` 在进入隧道前 +1，`socket.once('close')` 时 `closeTunnel()` 回填时长与帧统计并 -1（`active` 不会为负）。

### 3. 仍未实现（保持二期边界）

- **帧级 mock**：Worker 仍只接管握手期（返回 HTTP 响应），不能处理/伪造 WS 帧。
- **WS 专属流量落库**：握手与连接时长只在 `WsStatsService` 内存里，没有写进 `Traffic` 表（因此流量页看不到 WS 会话）。
- **帧级内容过滤**：仍只统计不解析内容，无法按帧内容拦截（有意边界，UI/文档需说明）。
