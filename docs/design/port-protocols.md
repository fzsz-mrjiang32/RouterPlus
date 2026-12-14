# 设计稿：按端口设置代理协议（http / socks5 / transparent）

> 状态：**一期 + SOCKS5 认证二期已实现（v2.0.0-a14）**：数据模型 protocol 字段、HTTP CONNECT 隧道、SOCKS5 CONNECT（带 SSRF 校验）、transparent 基础（优雅降级）与端口管理 UI 已落地；**SOCKS5 用户名/密码认证（RFC 1929）二期已实现**（`RP_SOCKS5_USER`/`RP_SOCKS5_PASS` 配置启用，恒定时间比较，不配则保持无认证兼容）。UDP ASSOCIATE、transparent IPv6 仍在二期。以下为设计原文，实现差异见文末「实现说明」。

## 目标

为指定监听端口配置**入站代理协议**：

| 协议 | 用途 | 客户端 |
|---|---|---|
| `http` | 普通 HTTP 代理（现有默认；`CONNECT` 隧道现行代码未支持，见下） | 浏览器 / curl `-x` |
| `socks5` | SOCKS5 入站代理，供把 RP++ 当 socks 网关用 | 各类支持 socks5 的客户端 |
| `transparent` | 透明代理：接收被 iptables 重定向进来的原始目标连接，按原始目的地址回源 | iptables TPROXY / REDIRECT |

出站到上游仍走现有 `upstream-client.ts`（正常 TLS 校验），本设计只改**入站**如何解析请求目标。

## 现状与 gap

- `openPort` 用 `createHttpServer(handler)` / `createHttpsServer(...)`，handler 是 `dispatchFor(port)`（按 Host + 路径分发站点）。
- HTTP 代理形态的请求（`GET http://host/path HTTP/1.1`，绝对 URL）Node 的 http server 能把 `req.url` 解析成绝对地址，现有分发逻辑未必处理；`CONNECT host:port` 走的是 `server.on('connect')`，当前**未注册**，会断开。
- 端口模型无协议字段，端口状态 `PortStatus` 无协议信息。

## 数据模型改动

```prisma
model GatewayPort {
  // ... 现有字段
  protocol String @default("http")  // http | socks5 | transparent
}
```

`GatewayPortInput` 增 `protocol: String`，GraphQL `GatewayPort` / `PortStatus` 增该字段。校验只允许三种取值，非法值回退 `http`。

## 各协议的接入方式

### http（默认，向后兼容）

- 保持现有 `createHttpServer` + `dispatchFor` 行为不变，确保存量用户零感知。
- 补充 `server.on('connect', ...)`：解析 `CONNECT host:port`，按站点规则决定放行 / 拒绝。
  - 放行：TCP 透传到目标（复用 WebSocket 设计里的 pipe 模式），用于 HTTPS 代理隧道。
  - 拒绝：返回 403 后断开。
  - 这是"HTTP 代理"完整形态的关键，本期一并补上。
- 绝对 URL 请求：`req.url` 为 `http://host/path` 时，解析出 host 作为目标主机参与站点匹配（与 Host 头一致性校验）。

### socks5

-  socks5 不是 HTTP，不能复用 `createHttpServer`。为该端口创建 `net.createServer(socket => ...)`：
  - 握手：读取 greeting（版本 5 + 方法列表）→ 选 `0x00 无认证`（可选 `0x02 用户名/密码`，凭据来自端口配置或全局 API key）→ 回复方法。
  - 请求：解析 `CONNECT`（IPv4 / IPv6 / 域名 + 端口），做目标校验（防 SSRF：禁止连私有段 / 本机，除非配置放行）。
  - 回复 `0x05 0x00 ...` 建立连接，随后把该 socket 交给 TCP 透传层，目标是解析出的 `host:port`（出站）。
  - 因为 socks5 代理的是任意 TCP，无法套用 HTTP 层的站点路由 / 规则改写（规则是按 HTTP 语义设计的）。**边界**：socks5 端口只做"带访问控制的 TCP 转发"，不执行 HTTP 规则。需在 UI 明确说明。
- UDP ASSOCIATE：一期不支持，回复"命令不支持"。

### transparent

- 同样用 `net.createServer`，但客户端连接是被 iptables REDIRECT/TPROXY 转过来的，原始目的地址不在报文里：
  - Linux 用 `SO_ORIGINAL_DST`（`getsockopt` `SOL_IP/IPPROTO_TCP`）取原始 `host:port`；TPROXY 需要 `IP_TRANSPARENT` 能力。
  - 取到原始目标后按 HTTP 解析（因为被透明代理进来的通常是 HTTP 流量），构造一个"虚拟请求"交给现有 `dispatchFor` 链路，复用站点路由 / 规则 / 缓存。
- 这要求端口具备 `CAP_NET_ADMIN` / `CAP_NET_RAW` 能力——与 a12 的 `CAP_NET_BIND_SERVICE` 加固同机制（systemd AmbientCapabilities + setcap），需在升级脚本里按需授权并给运维说明 iptables 规则示例。

## 安全与验证点

- **SSRF**：socks5 / transparent 允许客户端指定任意目标，必须做目标校验（禁止环回 / 内网段 / 元数据地址 `169.254.169.254`），可配白名单放行。这是最高优先级的安全项。
- 端口能力按需授予，`transparent` 之外的端口不申请 NET_ADMIN。
- CONNECT / socks5 隧道不落流量表的响应体（TCP 字节流无边界），记录连接级元数据（目标、时长、字节数、是否放行）。
- 回归测试：http CONNECT 放行/拒绝、socks5 握手与 CONNECT、目标校验拦截内网、transparent 原始目标解析、非法 protocol 回退、端口协议与 TLS 组合的合法性（如 socks5 端口不应套 TLS）。

## 分期

1. 一期：数据模型 + UI 下拉；HTTP CONNECT 隧道；socks5 TCP 代理（无认证 + 访问控制）；transparent 基础（Linux SO_ORIGINAL_DST）。
2. 二期：socks5 用户名/密码认证、UDP ASSOCIATE、transparent 的 IPv6 / 更细的规则集成。

## 与产品定位的关系

RP++ 定位是"自托管的流量代理与改写网关"——按端口支持 http/socks5/transparent 正是这一定位的自然延伸。但要明确：** socks5 / transparent 端口提供的是带访问控制的 TCP 转发，不承载 HTTP 规则改写**；HTTP 规则能力仍由 `http` 协议端口提供。避免用户误以为任意端口都能改写流量。

---

## 实现说明（v2.0.0-a14 一期）

- **数据模型**：`GatewayPort.protocol`（默认 `http`，迁移 `20261228000000_gateway_port_protocol`）；GraphQL `GatewayPort` / `GatewayPortInput` / `PortStatus` 增加该字段，非法值回退 http。
- **HTTP CONNECT**：`ListenerManager` 注册 `server.on('connect')`，解析 `host:port`，SSRF 校验通过后回 `200 Connection Established` 并 TCP 双向透传；拒绝回 403。
- **SOCKS5**：`net.createServer` 处理握手——greeting（无认证 0x00）/ CONNECT（IPv4/域名/IPv6）；`parseGreeting`/`parseRequest`/`reply` 为纯函数（单测覆盖）。一期只支持 CONNECT，UDP ASSOCIATE 回"命令不支持"（0x07）。
- **transparent**：`net.createServer` + `SO_ORIGINAL_DST` 解析接口（`globalThis.__rpplusOriginalDst`）。一期**优雅降级**：无原生解析器时对连接告警并拒绝，不误当普通 HTTP 处理；需二期接入原生 addon 并配置 CAP_NET_ADMIN。
- **SSRF**：`src/proxy/tcp-target.ts` 统一拦截环回/内网/元数据地址，`RP_TCP_ALLOWLIST` 环境变量支持精确 host[:port] 与 IPv4 CIDR 放行（默认不放行）。三种协议共用。
- **TCP 透传**：`src/proxy/tcp-tunnel.ts` 双向 `pipe`，任一方 close/error 销毁对端。隧道不落流量表响应体（无边界）。
- **安全边界**：socks5 / transparent 端口**只做带访问控制的 TCP 转发，不执行 HTTP 规则改写**；仅 `http` 协议端口承载 HTTP 规则能力。UI 明确标注。
- **降级**：非 http 端口用 `net.Server`（无 HTTP upgrade/TLS）；与主端口/控制台端口隔离（`consoleOnly` 强制 http），协议或 TLS 变更时自动重开端口。

---

## 二期实现说明（v2.0.0-a14 · SOCKS5 认证）

- **协议**：`src/proxy/socks5.ts` 补齐 RFC 1929 用户名/密码认证——`selectMethod(greeting, authRequired)` 在要求认证时只选 0x02（客户端不支持则 0xff，**绝不静默降级到无认证**，避免认证被绕过）；`parseAuthRequest` / `authReply` / `verifyAuth` 为纯函数，16 项单测覆盖。
- **凭证**：`RP_SOCKS5_USER` 与 `RP_SOCKS5_PASS` 同时配置才启用认证；未配置保持一期无认证行为，向下兼容现有部署。
- **时序防护**：`credentialsEqual` 用恒定时间比较（长度不等也走完整循环），避免用户名/密码时序侧信道。
- **状态机**：`ListenerManager.handleSocks5` 从 `greeting → request` 扩展为 `greeting → auth → request`，认证失败回 STATUS=0x01 并断开。
- **仍在二期**：UDP ASSOCIATE（当前回 0x07 命令不支持）、transparent IPv6 / 原生 addon、更细的规则集成。
