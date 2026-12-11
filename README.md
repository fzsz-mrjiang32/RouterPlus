# RouterPlus++ (RP++)

一个自托管的**流量改写网关**：把反向代理、可编排的规则引擎和实时流量观测放进一个进程，单文件 SQLite 落库，不依赖任何外部服务。

用它可以做到：把某个接口的响应换成你想要的、在请求到达上游前改写它、按条件拦截或跳转、看清每一个请求在 DNS / TCP / TLS / 响应各阶段花了多少时间。规则匹配了什么、实际执行了什么，都逐条记录。

> **使用边界**：这是给**自有设备与自有账号**做协议联调、故障注入和流量分析用的实验工程。规则改写只发生在你部署的这一层，服务端到上游始终走正常 TLS 校验。请勿用于绕过他人的设备管理策略。

![概览](docs/screenshots/dashboard.png)

> 截图采自 v0.7.3，侧栏当时是 12 项；v0.10.0 起已收敛为 5 项（总览 / 流量 / 规则 / 站点 / 设置），以实际界面为准。

## 特性

> **RP++（RouterPlus++）** 在原流量改写网关之上新增：
>
> - **Pages（页面）**：把托管文件夹声明为一个静态页面，与规则一起并入路由；站点上游可直接指向某个 Page 或文件夹。
> - **Workers**：自托管的轻量 JS 脚本运行时（类 Cloudflare Workers 心智模型），挂载到路径即可在请求链里执行，带 `KV` 与 `console`。
> - **CPU / 内存占用**：侧栏常驻显示，设置更含负载与运行时间；Workers 页顶部有完整资源条。
> - **默认上游文件夹化**：弃用 `UPSTREAM_BASE` 环境变量作为运行期默认上游，改由「设置 → 网络 → 默认上游文件夹」承载；未命中站点的处理改为可在「设置 → 网络 → 未匹配站点规则」编辑的 JSON 规则。
> - **首页按浏览频率排序 + 仓库动态**：快捷入口按 localStorage 记录的访问频率排序；桌面右侧 / 手机底部展示 GitHub Release 与 Commit 动态。
> - **导航统一**：手机底栏与电脑侧栏使用同一份 5 项清单；策略编辑器 / 会话归入 boeyu 模块，关闭插件即从入口消失。
> - **品牌统一**：全仓库（含仓库名、部署脚本、OTA 信任源、关于页）统一为 RouterPlus++ / RP++，仓库 slug 为 `fzsz-mrjiang32/RouterPlus`。

**规则引擎**

- 六种动作：`mock`（直接回包）、`rewrite`（改写请求/响应）、`block`（403）、`redirect`（跳转）、`drop`（断连）、`passthrough`（透传）
- 按 `priority` 排序，首条命中即生效；同一请求可叠加多条 `rewrite`
- 条件 DSL：按 `status` / `method` / `path` / `query.*` / `header.*` / `body` / `user.*` / `clientIp` 组合判断，支持 `and` / `or` / `not`
- 改写步骤可编排：JSON Patch、正则替换、请求体置空、响应头增删、模板变量（`{{query.foo}}`、`{{user.accountKey}}`）
- mock 可返回内联文本或上传的响应文件（自动嗅探 content-type，二进制原样回）
- WAF 预设一键展开成普通 `block` 规则，之后仍可逐条微调

**命中可见**

流量面板不笼统显示"已匹配"，而是列出**匹配到的全部规则**和**每条的执行状态**：

```
命中规则      匹配 2 条规则，实际执行 1 条
  ● WAF: SQL 注入     拦截    匹配未执行    条件未满足
  ● 兜底（全透传）     透传    已执行
```

通配路径的 WAF 规则会命中每一个请求的地址，但绝大多数请求上它并不执行——这件事必须能在面板上说清楚，否则"已匹配"三个字会持续误导人。

![详情](docs/screenshots/detail-drawer.png)

**流量观测**

- 分阶段耗时：DNS 解析 / TCP 建连 / TLS 握手 / 等待响应（TTFB）/ 下载，对齐浏览器 DevTools 的 waterfall 语义；上游连接复用 keep-alive，复用命中时标注「复用连接」而不是三个 0
- **流式透传**：SSE、大文件、二进制响应边收边发，不再「先落盘再转发」；不占内存、不受 64MB 缓冲上限约束
- 原文按字节还原（`/raw/:id`），二进制不落盘、base64 存库
- 一键生成规则、复制 cURL、重放请求、查看同路径历史
- 按路径 / 用户 / 设备 / 站点 / 状态码 / 类型筛选
- 概览页走 SSE 推送（`/events`，3s 一帧）；流量列表为「首屏拉取 + 滚动加载」，并每 10s 轻量探测是否有新流量（总数走 5s 缓存，不打满 SQLite）

**策略编辑器**

把客户端 `getUserStrategy` 下发的那份 JSON 变成可读可改可回溯的东西：

- 原稿 / 草稿分离：原 JSON 永不改写，随时能"以原稿为基底重新生成"
- 表单与 JSON 双视图：改字段同步到 JSON，改 JSON 回写表单
- 字段目录来自 APK 逆向（15 个顶层字段、6 层嵌套），不是手抄的
- 组件开关三态：0=恢复 / 1=整包禁用 / 2=按组件码精确禁用，按应用分组，选 2 才展开组件码
- 设备接口白名单：72 项（1000-1071）按 21 组渲染，勾选=放行，空串=全锁（醒目警告）
- preferenceCustom：208 字段分组表单 + 原始 JSON 双视图，未知键/类型不符行内提示
- 设备号反查归属：走服务端 ygk 协议，命中后展示 displayName + uid，token 不落库
- 生成时自动换 `randomNum`（不换设备不会重新应用）、补 `networkMode` 缺省、去重组件、重排桌面图标 `order`
- 差异视图只列真正变化的字段；问题面板分 `ERR` / `WARN` 两档

字段依据见 [docs/strategy-schema.md](docs/strategy-schema.md)；v0.9.8 的四处逆向纠正与改动清单见 [docs/strategy-v0.9.8.md](docs/strategy-v0.9.8.md)。

历史策略排查（只读）：`pnpm --filter server audit:strategy`，重点找 `state=1` 却带 `componentCode` 的记录。

**网关**

- 多站点：按 `Host` 与端口分发，每站点可绑定独立上游、身份模块与证书
- 证书：自签（首次启动自动生成）、ACME HTTP-01 自动签发与续期、Cloudflare DNS-01
- IP 身份聚合、设备与会话追踪、IP / 设备封禁
- 身份口径：**用户名是唯一主键**，`uid` 与 16 位 hex 设备号作辅助线索，加密 `deviceKey`（RSA 密文）一律不落库
- 按 `Authorization` 令牌追踪：登录响应里的 `userToken` 落到会话，之后任何带同一令牌的请求都能把会话续上，直到 `getUserStatus` 回 `101` 才置空
- 用户策略中心：按用户名存一份策略 JSON，控制台、API 密钥、ygk-query 三条写入路径共用，`updatedBy` 记来源

**对外接口（API 密钥）**

- `npk_` 前缀密钥 + 5 个权限位（`sessions:read/write`、`traffic:read`、`policy:read/write`），库里只存哈希
- `/api/v1` 一套 REST：会话查询与封禁、流量查询、用户策略读写
- 详情见 [docs/api-keys.md](docs/api-keys.md)

**客户端协议**

把 launcher 的接口协议单独整理成文档：登录三种姿势、`getUserStatus` 的 `101` 语义、RSA 分块容器格式、`UserInfo` / 策略字段表。

见 [docs/client-protocol.md](docs/client-protocol.md)。

**安全**

- 控制台 API 全字段 HMAC 签名（`METHOD\nPATH\nTS\nNONCE\nsha256(body)`，±300s 时钟容差，nonce 5 分钟防重放）；覆盖 `/graphql` `/replay` `/auth` `/tools` `/ota` `/rule-asset`。`/raw` 与 `/events` 因浏览器 `window.open` / `EventSource` 无法加自定义头，仅 JWT + 会话保护
- OTA 信任链（v0.11.8.1 起）：更新源必须落在 GitHub / gh-proxy 等权威域名（`isTrustedOtaSource`），`update.sh` / `project.b64` 的 sha256 与 manifest 逐一对齐；脚本落在数据目录私有子目录（0700/0600）执行，不再使用 `/tmp`。**已不再使用 manifest 签名**——历史私钥在多变环境里不可用，改为权威源白名单 + 哈希一致性
- 出站 URL 强制同 origin + 同路径前缀，`../` 越界直接拒绝（SSRF）
- 站点响应缓存**只服务匿名 GET**：带 `Authorization` / `Cookie`、响应带 `Vary`、请求声明 `no-store`/`no-cache` 的一律绕过（v0.11.8 修复跨用户串号）
- 代理请求体默认 32MB、上游响应体默认 64MB 硬上限，超限即断，防内存打爆
- 入库脱敏两个**独立开关**（设置 → 安全，默认都关）：请求体脱敏（`maskSensitiveBody`）、请求头脱敏（`maskSensitiveHeaders`）。关闭时 `authorization` / `cookie` 原文落库——这是按令牌追踪用户的前提；打开后一律替换为 `***`，同时令牌只存哈希，追踪能力不变
- 活凭证只存进程内存（LRU，30 分钟 TTL），绝不落库；管理会话 signKey 由 `JWT_SECRET` + sid 运行时派生，不落库
- 管理端 bcrypt + JWT（HttpOnly cookie，可在「设置 → 安全」开启仅 HTTPS 传输）+ 登录限流 + 单会话
- 可信代理白名单、CORS 白名单均在「设置 → 安全」可视化配置、即时生效；`/events` 本机免认证默认关闭

## 快速开始

需要 **Node.js ≥ 20** 与 **pnpm**。整套东西在树莓派 4 级别（1–2 GB 内存）即可常驻，内存占用约 120 MB。

```bash
pnpm install
cp .env.example .env
```

编辑 `.env`，至少改这三项：

```ini
ADMIN_PASSWORD="换成一个强密码"
JWT_SECRET="换成一个 32 字节随机串"
UPSTREAM_BASE="https://你的上游地址"
```

然后：

```bash
pnpm db:migrate   # 建表（幂等）
pnpm build        # 构建前端 + 服务端
pnpm start        # 迁移 + 启动，默认 8080
```

打开 `http://<机器IP>:8080/_console/`，用 `ADMIN_PASSWORD` 登录。

开发模式（前后端分离热更新）：

```bash
pnpm dev:server   # 8080，nest --watch
pnpm dev:web      # 5173，Vite 把 /graphql /auth /raw 代理到 8080
```

## 配置

`.env` 统一放在仓库根目录（`src/env.ts` 会依次尝试 `./.env` 与 `../../.env`）。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `file:./data/rpplus.db` | SQLite 路径，相对 `packages/server/prisma` |
| `UPSTREAM_BASE` | `https://s.boeyu.com` | 默认上游，仅首次建库写入，之后以库为准 |
| `ADMIN_PASSWORD` | — | 仅用于首次初始化管理员哈希，之后改这里不生效 |
| `JWT_SECRET` | — | JWT 签名密钥，建议 32 字节随机串 |
| `JWT_TTL` | `12h` | 登录有效期 |
| `HTTP_PORT` | `8080` | 明文 HTTP 端口（平台注入的 `PORT` 优先） |
| `HTTPS_PORT` | `8443` | TLS 端口，`TLS_ENABLED=0` 时关闭。**代码默认 8443**；`.env.example` 里写的是 443（绑定 443 需要 root，按部署方式自选） |
| `TLS_ENABLED` | `1` | 是否启用 HTTPS 双栈 |
| `BODY_LIMIT` | `2mb` | 请求体上限，超出部分截断 |
| `CONSOLE_PATH` | `/_console` | 控制台挂载前缀，改后需重启 |
| `CONSOLE_ENABLED` | `1` | 置 `0` 则关闭控制台，根路径完全让给代理 |
| `HMAC_ENFORCE` | `1` | 控制台 API 强制验签，置 `0` 可临时关闭（排障用） |
| `LOGIN_EXPIRED_STATUS` | 空 | 上游"登录失效"判定码，留空不改写 |
| `OTA_BASE_URL` | 空 | OTA 更新源，留空关闭在线更新；也可在设置页改 |
| `OTA_SHARE_CODE` | 空 | OTA 更新源分享码 |
| `OTA_ALLOW_ANY_SOURCE` | `0` | 置 `1` 允许任意域名的更新源（自建内网镜像应急用）；默认只认 GitHub / gh-proxy 权威域名 |
| `OTA_TRUSTED_REPOS` | `fzsz-mrjiang32/RouterPlus` | 权威源里允许的仓库 slug（逗号分隔）；fork 自建发布时改成自己的 |
| `OTA_ALLOW_HTTP` | `0` | 置 `1` 允许 http 更新源（默认拒绝，防中间人换脚本） |
| `COOKIE_SECURE` | `0` | 管理 cookie 仅经 HTTPS 传输（生产 TLS 后建议开启）。**v0.7.7 起首选「设置 → 安全」页面开关**；这里仅作首次建库初值 |
| `CORS_ORIGINS` | 空 | 逗号分隔的 CORS 白名单；留空 = 反射任意 Origin。同上，设置页可改 |
| `TRUSTED_PROXIES` | 空 | 逗号分隔 IP/CIDR；设置后仅列表内来源可信 `X-Forwarded-For`。同上，设置页可改 |
| `EVENTS_LOCAL_BYPASS` | `0` | 置 `1` 才允许本机免认证访问 `/events` 统计（默认关闭） |
| `PROXY_MAX_REQ_BYTES` | 32MB | 代理请求体上限，超限回 413 |
| `PROXY_MAX_RES_BYTES` | 64MB | 缓冲通路的上游响应体上限，超限中断转发（流式通路不受此限，见下） |
| `GRAPHQL_INTROSPECTION` | `0` | 置 `1` 开启 GraphQL introspection |

> `COOKIE_SECURE` / `CORS_ORIGINS` / `TRUSTED_PROXIES` 三项自 v0.7.7 起存库热生效：控制台「设置 → 安全」里改完立即生效，不用编辑 `.env`、不用重启。`.env` 里的值只在数据库首次初始化时作为默认值。

改 `AppConfig` 里的运行时配置（上游、封禁方式、错误率阈值、更新源等）不需要重启，在控制台设置页保存即生效。

## 部署

单机单进程，不需要 Docker、Redis 或任何数据库服务。

```bash
# 首次
pnpm install && cp .env.example .env   # 改密码与密钥
pnpm build
pnpm start
```

`scripts/start.sh` 只做两件事：`prisma migrate deploy`（幂等）+ `node packages/server/dist/main.js`。云平台注入 `PORT` 时会自动采用。

systemd：

```ini
[Unit]
Description=routerplus
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/routerplus
ExecStart=/bin/bash scripts/start.sh
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

备份就是复制一个文件：`packages/server/prisma/data/rpplus.db`。

> **不要把明文端口长期暴露到公网**。中间层需要明文 HTTP 才能让客户端跳过证书校验，因此 8080 应只对内网或 VPN 开放；确需公网访问时至少保留控制台密码并限制来源 IP。

### 发布 OTA

```bash
pnpm build && pnpm release:ota            # 产物在 dist/ota/<version>/
```

产物三件套：`project.b64`（源码 + dist 的 tar.gz base64）、`update.sh`、`manifest.json`（`version` + 两个文件的 sha256，**无签名**）。
放到更新源根目录即可，**注意脚本要另存一份名为 `update-script`**（运行端拉的是这个路径，WAF 对 `.sh` 后缀不友好）：

```
<更新源>/
  manifest.json
  update-script     # = update.sh
  project.b64
```

v0.11.8.1 起发布不再需要任何私钥（历史上要 `~/.rpplus/ota-sign-key.pem`，换台机器就没法发版）。安全性由「只从权威域名拉取 + sha256 一致性」保证：版本号或哈希被改，`update.sh` 校验不过就会中止并回滚。自建离线源需在实例上设 `OTA_ALLOW_ANY_SOURCE=1`，完整部署步骤见 [docs/deployment.md](docs/deployment.md)。

`update.sh` 的执行顺序：下载 → 校验哈希 → 备份 → 解包到暂存目录 → 覆盖（保留 `.env` 与 `prisma/data`）→ 装依赖 → 迁移 → 重启 → 健康检查，任一步失败自动回滚。

#### 下载源与镜像（v0.9.9）

GitHub Release 直连在国内经常超时，而 OTA 一旦下载失败就整轮回滚，所以下载环节做了三层：

| 方式 | 用法 | 说明 |
| --- | --- | --- |
| 交互选择 | 终端里直接 `bash deploy.sh`，或 `curl … | bash` | 列出「直连 / 各镜像 / 自定义」让你选；没有终端就跳过提问 |
| 自动切换 | 默认开启 | 直连失败（连不上/超时/5xx）依次换镜像重试 |
| 强制指定 | `OTA_DOWNLOAD_HOST=https://gh-proxy.com` | 跳过提问，直接用该主机；自动镜像仍作兜底 |
| 调整镜像表 | `OTA_MIRROR='https://gh-proxy.com/,https://ghfast.top/'` | 逗号分隔；`off` 关闭自动切换 |
| 关闭提问 | `OTA_INTERACTIVE=0` | 服务端后台 OTA 自动注入，不会卡在等输入 |

```bash
# 脚本本身走镜像（curl 拉不动 raw.githubusercontent 时）
curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh | bash

# 非交互 + 指定镜像
curl -fsSL …/deploy.sh | OTA_DOWNLOAD_HOST=https://gh-proxy.com bash
```

镜像**不改变信任链**：`project.b64` 用 manifest 里的 sha256 校验，而 manifest 本身只从权威域名取；
镜像返回错误页（HTTP 200 的 HTML）会因 sha256 不符被拦下并自动换源。镜像地址进 `curl` 前过白名单
（只允许 `http(s)://` + 字母数字与 `. _ ~ : / -`），不允许 shell 元字符。

## 架构

```mermaid
flowchart LR
  CLIENT[客户端 / 设备] -->|HTTP| GW[NestJS 网关<br/>规则引擎 + 反向代理]
  WEB[Vue 3 控制台] -->|GraphQL + HMAC| GW
  GW -->|命中 mock/rewrite| CLIENT
  GW -->|未命中或透传<br/>正常 TLS 校验| UP[上游服务]
  GW --> DB[(SQLite<br/>规则 / 流量 / 会话)]
```

请求处理顺序：

```
请求 → 保留前缀检查(/_console /health /raw)
     → 站点解析（Host / 端口）
     → 规则匹配（method + path → 条件 DSL）
     → drop / redirect / block / mock 提前结束
     → 改写请求 → SSRF 校验 → 上游请求（分阶段计时，keep-alive 复用）
     → 需要读 body？── 是 → 缓冲 → 改写响应 → 回写
                    └─ 否 → 流式 pipe（SSE / 大文件 / 二进制）
     → 脱敏 → 写 TrafficLog（含命中轨迹）
```

## 规则引擎

一条规则就是「什么请求」+「怎么处理」：

```jsonc
{
  "name": "退出管控口令校验（恒放行）",
  "priority": 10,
  "matchMethod": "POST",
  "matchPath": "user/user/userLogoutControl",
  "action": "mock",
  "mockStatus": 200,
  "mockBody": "{\"status\":200,\"msg\":\"success\",\"data\":null}"
}
```

带条件的规则（只在满足条件时执行）：

```jsonc
{
  "name": "WAF: SQL 注入",
  "priority": 5,
  "matchMethod": "*",
  "matchPath": "*",
  "action": "block",
  "condition": "{\"op\":\"pred\",\"field\":\"query.q\",\"cmp\":\"contains\",\"value\":\"sqli\"}"
}
```

`matchPath` 支持通配：`*` 匹配任意长度（含 `/`，即跨路径段）、`?` 匹配单个字符，`**` 与 `*` 等价（保留写法兼容，不做段级区分）。`priority` 越小越先执行。

改写规则可以叠加多条，按 `priority` 依次作用：

```jsonc
{
  "name": "开网",
  "matchPath": "user/user/getUserStrategy",
  "action": "rewrite",
  "rewriteSteps": "[{\"type\":\"jsonPatch\",\"patch\":[{\"op\":\"replace\",\"path\":\"/networkMode\",\"value\":2}]}]"
}
```

规则改动 1.5 秒内生效（缓存 TTL），写操作会立即失效缓存。

## 开发

```bash
pnpm -r lint     # eslint + vue-tsc
pnpm -r test     # 992 个用例 / 83 个文件
pnpm build       # web + server
```

测试覆盖规则匹配、条件 DSL、SSRF、脱敏、二进制还原、响应缓存（含凭证隔离）、流式透传、连接复用、HMAC 鉴权、规则命中轨迹等模块，除少量本地 http server 外不依赖数据库与外网。

改了 `prisma/schema.prisma` 之后要新建迁移：

```bash
pnpm --filter server exec prisma migrate dev --name <名字>
```

`prisma migrate deploy` 只应用已有迁移，不会生成新的——生产与 `start.sh` 走的是这条路径。

## 目录

```
routerplus/
├─ packages/cli/             设备协议 CLI（登录 / 保活 / 踢线）
├─ packages/server/
│  ├─ config/protocol.yaml   协议单一事实源（路径、字段、信封）
│  ├─ prisma/                schema + 迁移 + seed
│  └─ src/
│     ├─ proxy/              规则引擎 + 反向代理 + 上游客户端
│     ├─ rules/              规则匹配、命中轨迹、响应文件、WAF 预设
│     ├─ traffic/            流量记录、脱敏、会话、封禁
│     ├─ api-keys/           密钥 + 权限位 + /api/v1
│     ├─ user-policy/        用户策略存储（控制台 / API / ygk 共用）
│     ├─ plugins/boeyu/      客户端专属逻辑（字段表、状态码、身份解析）
│     ├─ gateway/            站点、证书、ACME、监听端口
│     ├─ auth/               bcrypt + JWT + HMAC 验签
│     └─ graphql/            code-first schema
├─ packages/web/             Vue 3 + Element Plus + Monaco
├─ docs/                     客户端协议、API 密钥、策略字段说明
└─ scripts/start.sh          单进程启动（迁移 + 服务）
```

## 已知限制

- **明文 HTTP 是设计前提**：客户端只在服务器地址不是 `https://` 时才跳过证书校验，所以中间层必须是明文。这也是它不适合长期暴露公网的原因。
- **上游 502 是预期行为**：上游超时或不可达时返回 `{"status":502,"msg":"upstream_error"}`，如实反馈而非伪造成功。
- **单进程单库**：多副本会各写各的 SQLite，不要水平扩展。
- **命中轨迹只对新记录生效**：升级前写入的历史流量没有 `matchedRules` 字段，面板会标注为「旧记录」。
- **响应体只有两条通路**：不需要读 body 的非 JSON 响应（SSE / 文件 / 图片 / 视频 / octet-stream）**边收边发**，不落完整 body，流量详情里只有前 64KB 预览与真实总字节数；JSON 以及被 rewrite/条件引用的响应走缓冲通路，受 `PROXY_MAX_RES_BYTES`（默认 64MB）限制。
- **不做 WebSocket 代理**：升级请求一律断开，站点级「阻止 WebSocket」开关只影响日志。同理 HTTP/2 只存配置不下发（界面已改为只读的能力说明）。
- **缓存只服务匿名 GET**：站点开启响应缓存后，带 `Authorization` / `Cookie` 的请求、响应带 `Vary` 的、请求声明 `no-store`/`no-cache` 的一律不进缓存。
- **控制台 API 需要 HMAC 签名**：用 `curl` 直接调 `/graphql` 会返回 401。脚本化调用请参考 `src/auth/hmac.middleware.ts` 的签名协议，或临时设 `HMAC_ENFORCE=0` 排障。

## 许可

GPL 3 License 
