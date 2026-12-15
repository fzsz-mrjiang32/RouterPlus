# RouterPlus++ (RP++)

RouterPlus++（RP++）是一个自托管的流量代理与改写网关，附带流量观测。它在本机接收 HTTP/HTTPS 请求，按规则改写或拦截，再转发给上游；每个请求的分阶段耗时、命中了哪条规则、实际执行了什么，都会记录下来。数据存在单个 SQLite 文件里，不依赖外部服务。

主要提供这些能力：按 host + 路径匹配规则改写请求/响应、mock 应答、拦截或跳转；把文件夹当作静态站点挂到路由上（Pages）；用 JavaScript 钩子在请求链里做自定义处理（Workers）；在流量面板里回看原文与耗时。

> **使用边界**：这是给自有设备与自有账号做协议联调、故障注入和流量分析用的实验工程。规则改写只发生在你部署的这一层，代理到上游始终走正常 TLS 校验。请勿用于绕过他人的设备管理策略。

- 项目地址：<https://github.com/fzsz-mrjiang32/RouterPlus>
- 当前版本：**v2.0.0-b2**（整型版本号 `versionCode=116`，OTA 按此判断新旧）。`pnpm start` 默认启动 Rust 五进程后端（bootstrap / sqlite / engine / panel / static），数据面与控制面已迁移；旧 NestJS 后端可用 `pnpm start:legacy` 或 `RP_USE_LEGACY=1` 回退。
- 一键部署见下方[部署](#部署)，完整 OTA 步骤见 [docs/deployment.md](docs/deployment.md)，界面规范见 [docs/ui-style.md](docs/ui-style.md)，发版流程与文案格式见 [docs/release-process.md](docs/release-process.md)，引擎档位能力与 Nest/Rust 行为对照见 [docs/engine-capabilities.md](docs/engine-capabilities.md)
- 集群 / CDN / WebSocket 规则 / 按端口代理的架构设计与一期实现状态见 [docs/design/README.md](docs/design/README.md)（四个功能均已在 v2.0.0-a14 落地一期，未实现部分见各自文档）
- 内存 / CPU 真实压测方法与结论见 [docs/diagnostics/memory-cpu-2026-12-14.md](docs/diagnostics/memory-cpu-2026-12-14.md)（结论：SSE/stats 路径无泄漏，真实场景 CPU <1%，已加固三个无界 Map）
- UI 重构（UnoCSS 令牌化 + Naive UI 兼容层与渐进迁移）见 [docs/ui-refactor.md](docs/ui-refactor.md)；界面规范仍以 [docs/ui-style.md](docs/ui-style.md) 为准

![首页](docs/screenshots/welcome.png)

> 以下截图均采自 RP++ v1.0.0 运行时真机界面（1600×1000）。手机底栏与电脑侧栏共用同一份 6 项导航（主页 / 概览 / 流量 / 站点与路由 / 更多功能 / 设置），以实际界面为准。

![概览](docs/screenshots/dashboard.png)

## 目录

- [特性](#特性)
- [快速开始](#快速开始)
- [配置](#配置)
- [部署](#部署)
- [架构](#架构)
- [规则引擎](#规则引擎)
- [Pages（静态页面）](#pages静态页面)
- [Workers（脚本运行时）](#workers脚本运行时)
- [资源占用](#资源占用)
- [开发](#开发)
- [目录结构](#目录结构)
- [已知限制](#已知限制)
- [许可](#许可)

## 特性

### 规则引擎

- 六种动作：`mock`（直接回包）、`rewrite`（改写请求/响应）、`block`（403）、`redirect`（跳转）、`drop`（断连）、`passthrough`（透传）
- 按 `priority` 排序，首条命中即生效；同一请求可叠加多条 `rewrite`
- 条件 DSL：按 `status` / `method` / `path` / `query.*` / `header.*` / `body` / `user.*` / `clientIp` 组合判断，支持 `and` / `or` / `not`
- 改写步骤可编排：JSON Patch、正则替换、请求体置空、响应头增删、模板变量（`{{query.foo}}`、`{{user.accountKey}}`）
- mock 可返回内联文本或上传的响应文件（自动嗅探 content-type，二进制原样回）
- WAF 预设一键展开成普通 `block` 规则，之后仍可逐条微调
- 规则改动 1.5 秒内生效（缓存 TTL），写操作会立即失效缓存

### 命中可见

流量面板不笼统显示"已匹配"，而是列出**匹配到的全部规则**和**每条的执行状态**：

```
命中规则      匹配 2 条规则，实际执行 1 条
  ● WAF: SQL 注入     拦截    匹配未执行    条件未满足
  ● 兜底（全透传）     透传    已执行
```

通配路径的 WAF 规则会命中每一个请求的地址，但绝大多数请求上它并不执行——这件事必须能在面板上说清楚，否则"已匹配"三个字会持续误导人。

![详情](docs/screenshots/detail-drawer.png)

### 流量观测

- 分阶段耗时：DNS 解析 / TCP 建连 / TLS 握手 / 等待响应（TTFB）/ 下载，对齐浏览器 DevTools 的 waterfall 语义；上游连接复用 keep-alive，复用命中时标注「复用连接」而不是三个 0
- **流式透传**：SSE、大文件、二进制响应边收边发，不再「先落盘再转发」；不占内存、不受 64MB 缓冲上限约束
- 原文按字节还原（`/raw/:id`），二进制不落盘、base64 存库
- 一键生成规则、复制 cURL、重放请求、查看同路径历史
- 按路径 / 用户 / 设备 / 站点 / 状态码 / 类型筛选
- 概览页走 SSE 推送（`/events`，3s 一帧）；流量列表为「首屏拉取 + 滚动加载」，并每 10s 轻量探测是否有新流量（总数走 5s 缓存，不打满 SQLite）
- 桌面端表格紧凑排版免横向滑动；空路径统一归显示为 `/`；路径 / IP / 站点补 tooltip

### Pages（静态页面）

- 把文件管理中的任意文件夹声明为一个 Page（指定 `routePrefix` 与 `indexFile`），作为静态站点并入路由，与规则一起参与匹配
- 站点上游可直接指向「已有 Page」或「文件夹」，不再只能填 URL
- 严格路径防逃逸校验（`..`、绝对路径、反斜杠一律拒绝），按扩展名嗅探 content-type
- **大文件（≥1MB）走流式回源**（`createReadStream().pipe`），不整体读入内存

### Workers（脚本运行时）

- 自托管的轻量 JS 脚本运行时，**脚本 API 对齐 mitmproxy addon 心智模型**：注入 `flow`（`flow.request` / `flow.response` / `flow.kill()`），用 `addEventListener('request'|'response', fn)` 或具名 `request(flow)` / `response(flow)` 写钩子
- 修复早期限制：**KV 持久化**（SQLite，重启不丢）、**支持 async 与受控 fetch**、**标准 Response**、**可配超时**；仍兼容旧的顶层 `return` / `__respond` 写法
- 可挂载到站点路径，在请求链里执行，也可在控制台手动试运行并查看 flow 快照；带执行次数与最近运行时间统计

![Workers](docs/screenshots/workers.png)

### 资源占用

- 侧栏常驻显示 CPU / 内存占用（每 5s 刷新）；Workers 页顶部提供含负载、运行时间、平台与 Node 版本的完整资源条

### 首页与导航

- 首页快捷入口按**浏览频率**排序（localStorage 记录，点得越多排得越靠前）
- 首页展示**仓库动态**：GitHub Release 与 Commit（桌面端在页面列表右侧、手机端在页面最下方；离线自动降级）
- 手机底栏与电脑侧栏同源同一份 **6 项**清单（主页 / 概览 / 流量 / 站点与路由 / 更多功能 / 设置），宽屏为侧栏、窄屏为底栏，不存在两套导航
- **站点与路由页**（`/site-routing`）顶层两个主分区：站点接入（站点 / 证书 / 模块 / 端口 / DNS）与路由规则。路由分区收敛为三个 Tab：规则（含规则组管理弹窗、WAF 策略弹窗）→ 策略 → Workers & Pages（脚本与静态页合并，页内 `?kind=` 切换）
- **匹配试算（dry-run）已移除**：规则效果以真实流量与命中轨迹为准，不再提供在历史样本上的试算
- **更多功能**收拢低频入口：文件管理 / 会话 / IP 身份 / 插件 / 统计 / 日志 / 文档 / 关于；设置页只留真正的配置项
- 旧地址（`/rules`、`/workers`、`/routing`、`/gateway`、`/rule-groups`、`/strategy`、`/pages`、`/dns` 等）全部 redirect 到「站点与路由」对应分区，书签与外部文档链接不失效
- **API 密钥页内置交互式 API 文档**：选端点 + 填密钥即可在浏览器试调 `/api/v1`，文档清单与后端接口有防漂移测试锁定
- 策略编辑器与会话归入 boeyu 模块，关闭 `identity.boeyu` 插件后入口与路由一并消失

### 全局搜索（⌘K / Ctrl+K）

- 三层索引：**静态**（导航、站点与路由页各分区 Tab、更多功能、设置分类，零请求即时可用）、**数据**（规则 / Workers / Pages / 站点 / 文件 / 会话，打开面板时后台拉一次轻量字段后缓存）、**插件**（插件的 `searchProvider`，250ms 防抖 + 服务端 800ms 超时）
- 空格分词、全部命中才算匹配；打分顺序：标题前缀 > 标题包含 > 副标题包含，同分按分组权重再按标题长度
- 插件搜索是**扩展点**：插件关掉后其分组自动消失，不会留下「点进去说模块未启用」的死链

### 界面密度

- 按钮 / 输入框 / 下拉的统一高度可选 **紧凑 34px / 标准 38px / 宽松 44px**（设置 → 外观），写在 `html[data-density]` 上，由 `--ctl-h` 令牌驱动
- 只影响控件尺寸，不改字号与间距比例；偏好随配置导出/导入一起走（`AppConfig.uiDensity`）

### 策略编辑器（boeyu 模块）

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

字段依据见 [docs/strategy-schema.md](docs/strategy-schema.md)（历史逆向纠正已并入该文档）。历史策略排查（只读）：`pnpm --filter server audit:strategy`，重点找 `state=1` 却带 `componentCode` 的记录。

> 策略编辑器与会话页由 **boeyu 模块**提供（boeyu 是独立模块，非内置核心能力）。v1.0.4 起页面入口不再随模块开关隐藏；删除 boeyu 模块后其能力从内核消失，主干不留功能残壳。

### 网关

- 多站点：按 `Host` 与端口分发，每站点可绑定独立上游（URL / Page / 文件夹）、身份模块与证书
- 证书：自签（首次启动自动生成）、ACME HTTP-01 自动签发与续期、Cloudflare DNS-01
- IP 身份聚合、设备与会话追踪、IP / 设备封禁
- 身份口径：**用户名是唯一主键**，`uid` 与 16 位 hex 设备号作辅助线索，加密 `deviceKey`（RSA 密文）一律不落库
- 按 `Authorization` 令牌追踪：登录响应里的 `userToken` 落到会话，之后任何带同一令牌的请求都能把会话续上，直到 `getUserStatus` 回 `101` 才置空
- 用户策略中心：按用户名存一份策略 JSON，控制台、API 密钥、ygk-query 三条写入路径共用，`updatedBy` 记来源

### 对外接口（API 密钥）

- `npk_` 前缀密钥 + 5 个权限位（`sessions:read/write`、`traffic:read`、`policy:read/write`），库里只存哈希
- `/api/v1` 一套 REST：会话查询与封禁、流量查询、用户策略读写
- 详情见 [docs/api-keys.md](docs/api-keys.md)

### 客户端协议

把 launcher 的接口协议单独整理成文档：登录三种姿势、`getUserStatus` 的 `101` 语义、RSA 分块容器格式、`UserInfo` / 策略字段表。见 [docs/client-protocol.md](docs/client-protocol.md)。

### 安全

- 控制台 API 全字段 HMAC 签名（`METHOD\nPATH\nTS\nNONCE\nsha256(body)`，±300s 时钟容差，nonce 5 分钟防重放）；覆盖 `/graphql` `/replay` `/auth` `/tools` `/ota` `/rule-asset`。`/raw` 与 `/events` 因浏览器 `window.open` / `EventSource` 无法加自定义头，仅 JWT + 会话保护
- OTA 信任链：更新源必须落在 GitHub / gh-proxy 等权威域名（`isTrustedOtaSource`，权威 slug `fzsz-mrjiang32/RouterPlus`），`update.sh` / `project.b64` 的 sha256 与 manifest 逐一对齐；脚本落在数据目录私有子目录（0700/0600）执行，不再使用 `/tmp`。**已不再使用 manifest 签名**——历史私钥在多变环境里不可用，改为权威源白名单 + 哈希一致性
- 出站 URL 强制同 origin + 同路径前缀，`../` 越界直接拒绝（SSRF）
- 站点响应缓存**只服务匿名 GET**：带 `Authorization` / `Cookie`、响应带 `Vary`、请求声明 `no-store`/`no-cache` 的一律绕过（修复跨用户串号）
- 代理请求体默认 32MB、上游响应体默认 64MB 硬上限，超限即断，防内存打爆
- 入库脱敏两个**独立开关**（设置 → 安全，默认都关）：请求体脱敏（`maskSensitiveBody`）、请求头脱敏（`maskSensitiveHeaders`）。关闭时 `authorization` / `cookie` 原文落库——这是按令牌追踪用户的前提；打开后一律替换为 `***`，同时令牌只存哈希，追踪能力不变
- 活凭证只存进程内存（LRU，30 分钟 TTL），绝不落库；管理会话 signKey 由 `JWT_SECRET` + sid 运行时派生，不落库
- 管理端 bcrypt + JWT（HttpOnly cookie，可在「设置 → 安全」开启仅 HTTPS 传输）+ 登录限流 + 单会话
- 可信代理白名单、CORS 白名单均在「设置 → 安全」可视化配置、即时生效；`/events` 本机免认证默认关闭
- **Under Attack 应急模式**：遭遇 CC 洪泛时在「设置 → 安全」一键开启全局每 IP 限流，超限直接 429、不进规则匹配、不落流量正文；管理员白名单 IP 豁免，重启自动关闭。详见 [docs/under-attack.md](docs/under-attack.md)

## 快速开始

需要 **Node.js ≥ 20** 与 **pnpm**。整套东西在树莓派 4 级别（1–2 GB 内存）即可常驻，内存占用约 120 MB。

```bash
pnpm install
cp .env.example .env
```

编辑 `.env`，至少改这两项：

```ini
ADMIN_PASSWORD="换成一个强密码"
JWT_SECRET="换成一个 32 字节随机串"
```

> **默认上游的变化（RP++）**：运行期默认上游不再由 `UPSTREAM_BASE` 环境变量决定，改由「设置 → 网络 → 默认上游文件夹」承载——把文件管理里的某个文件夹设为默认上游，未命中站点的请求会先从这个文件夹回源。`UPSTREAM_BASE` 仅作为首次建库的初值与最终兜底地址。未命中站点时的回包规则可在「设置 → 网络 → 未匹配站点规则」以 JSON 编辑。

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

`.env` 统一放在仓库根目录（`src/env.ts` 会依次尝试 `./.env` 与 `../../.env`）。除特别说明外，下列值都只在**数据库首次初始化**时作为初值写入，之后以库为准，在控制台对应设置页热改生效、无需重启。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `file:./data/rpplus.db` | SQLite 路径，相对 `packages/server/prisma` |
| `ADMIN_PASSWORD` | — | 仅用于首次初始化管理员哈希，之后改这里不生效 |
| `JWT_SECRET` | — | JWT 签名密钥，建议 32 字节随机串 |
| `JWT_TTL` | `12h` | 登录有效期 |
| `UPSTREAM_BASE` | `https://s.boeyu.com` | 首次建库兜底上游地址；**运行期默认上游请改用「设置 → 网络 → 默认上游文件夹」** |
| `DEFAULT_UPSTREAM_FOLDER` | 空 | RP++ 默认上游文件夹名（对应文件管理里的文件夹），仅首次建库初值；运行期在「设置 → 网络」改 |
| `UNMATCHED_SITE_RULE` | 空 | RP++ 未匹配站点规则 JSON，仅首次建库初值；运行期在「设置 → 网络」改 |
| `HTTP_PORT` | `8080` | 明文 HTTP 端口（平台注入的 `PORT` 优先；`.env.example` 里为 80） |
| `HTTPS_PORT` | `8443` | TLS 端口，`TLS_ENABLED=0` 时关闭。代码默认 8443；`.env.example` 里写的是 443（绑定 443 需要 root，按部署方式自选） |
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
| `COOKIE_SECURE` | `0` | 管理 cookie 仅经 HTTPS 传输（生产 TLS 后建议开启）。首选「设置 → 安全」页面开关 |
| `CORS_ORIGINS` | 空 | 逗号分隔的 CORS 白名单；留空 = 反射任意 Origin。设置页可改 |
| `TRUSTED_PROXIES` | 空 | 逗号分隔 IP/CIDR；设置后仅列表内来源可信 `X-Forwarded-For`。设置页可改 |
| `MASK_SENSITIVE_BODY` | `0` | 落库前是否给请求体脱敏；设置页可改 |
| `MASK_SENSITIVE_HEADERS` | `0` | 落库前是否给请求头（`authorization`/`cookie`）脱敏；设置页可改 |
| `EVENTS_LOCAL_BYPASS` | `0` | 置 `1` 才允许本机免认证访问 `/events` 统计（默认关闭） |
| `PROXY_MAX_REQ_BYTES` | 33554432 | 代理请求体上限（32MB），超限回 413 |
| `PROXY_MAX_RES_BYTES` | 67108864 | 缓冲通路的上游响应体上限（64MB），超限中断转发（流式通路不受此限） |
| `GRAPHQL_INTROSPECTION` | `0` | 置 `1` 开启 GraphQL introspection |
| `IP_GEO_ENABLED` | `1` | IP 归属查询总开关，置 `0` 关闭（私网仍判「内网」） |
| `IP_GEO_REMOTE` | `1` | 本地 ip2region 库查不到时，是否走云端（ipwho.is）兜底；结果按 /24 网段缓存；置 `0` 只保留本地库 |

> `COOKIE_SECURE` / `CORS_ORIGINS` / `TRUSTED_PROXIES` / `MASK_SENSITIVE_*` 等自 v0.7.7 起存库热生效：控制台「设置 → 安全」里改完立即生效，不用编辑 `.env`、不用重启。`.env` 里的值只在数据库首次初始化时作为默认值。

改 `AppConfig` 里的运行时配置（上游、默认上游文件夹、未匹配规则、封禁方式、错误率阈值、更新源等）不需要重启，在控制台设置页保存即生效。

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
Description=RouterPlus++ (RP++) gateway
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

产物三件套：`project.b64`（源码 + dist 的 tar.gz base64）、`update.sh`、`manifest.json`（`version` + 两个文件的 sha256，**无签名**）。放到更新源根目录即可，**注意脚本要另存一份名为 `update-script`**（运行端拉的是这个路径，WAF 对 `.sh` 后缀不友好）：

```
<更新源>/
  manifest.json
  update-script     # = update.sh
  project.b64
```

发布不再需要任何私钥（历史上要 `~/.rpplus/ota-sign-key.pem`，换台机器就没法发版）。安全性由「只从权威域名拉取 + sha256 一致性」保证：版本号或哈希被改，`update.sh` 校验不过就会中止并回滚。自建离线源需在实例上设 `OTA_ALLOW_ANY_SOURCE=1`，完整部署步骤见 [docs/deployment.md](docs/deployment.md)。

`update.sh` 的执行顺序：下载 → 校验哈希 → 备份 → 解包到暂存目录 → 覆盖（保留 `.env` 与 `prisma/data`）→ 装依赖 → 迁移 → 重启 → 健康检查，任一步失败自动回滚。

#### 下载源与镜像

GitHub Release 直连在国内经常超时，而 OTA 一旦下载失败就整轮回滚，所以下载环节做了三层：

| 方式 | 用法 | 说明 |
| --- | --- | --- |
| 交互选择 | 终端里直接 `bash deploy.sh`，或 `curl … \| bash` | 列出「直连 / 各镜像 / 自定义」让你选；没有终端就跳过提问 |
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

镜像**不改变信任链**：`project.b64` 用 manifest 里的 sha256 校验，而 manifest 本身只从权威域名取；镜像返回错误页（HTTP 200 的 HTML）会因 sha256 不符被拦下并自动换源。镜像地址进 `curl` 前过白名单（只允许 `http(s)://` + 字母数字与 `. _ ~ : / -`），不允许 shell 元字符。

## 架构

### 进程结构

生产默认形态是单进程：管理后端（NestJS）同时承担控制面与数据面。Rust engine 是一个**可选的预览数据面**——独立进程、tokio 多线程，但能力尚未齐平，切过去时缺的能力会自动回退到 NestJS 稳定内核。正在把 nest 数据面也拆成独立进程，与管理后端解耦。

```mermaid
flowchart TB
  WEB[管理前端 Vue 3] -->|GraphQL/REST| BE[管理后端 NestJS<br/>控制面 + 默认数据面]
  BE -->|可选：IPC 下发规则/拉统计| ENG[预览数据面 Rust engine<br/>能力未齐平，缺项回退]
  CLIENT[客户端/设备] -->|HTTP| BE
  CLIENT -.->|切换后| ENG
  BE -->|透传 正常TLS校验| UP[上游服务]
  BE --> DB[(SQLite)]
```

- **管理前端**：`packages/web`（Vue 3），只做展示与操作，不碰数据面。
- **管理后端**：`packages/server`（NestJS），控制面（认证、配置、规则 CRUD、流量查询、OTA）+ 默认数据面（代理转发、规则、WAF、改写、Workers）。
- **预览数据面 engine**：`packages/engine`（Rust + tokio），可选启用，当前实现 HTTP 转发、规则动作（pass/mock/deny/drop/redirect）、站点路由、WAF、头/体改写与统计；Workers 与脚本步尚未实现，命中这些配置时会整体回退 NestJS。
  - 启动：`pnpm build:engine && bash scripts/start-engine.sh --daemon`（数据面默认 `:18080`，控制面 `:19090`，均可用 `ENGINE_LISTEN`/`ENGINE_CONTROL` 改）。
  - 验证：`curl http://127.0.0.1:19090/health`（含 `versionCode`）、`/modules`（模块与能力）、`/stats`（多维统计）。
- **模块**：内置核心能力（DNS/证书、安全、多站点）编入主干；boeyu 通过统一 `Module trait` 接入，可作为独立模块增删。
- **版本体系**：`version.json` 的 `version`（展示，如 `2.0.0-a1`）+ `versionCode`（整型，如 `100`）双字段；**OTA 只按 `versionCode` 判断新旧**，展示版本含预发布后缀不参与比较。`/health`、`manifest.json`、`update.sh` 重启校验均带 `versionCode`，老包缺 code 时回退字符串比较。
- **应用内检查更新（v2.0.0-a6 修复）**：关于页「检查更新」从**仓库根目录 `versions.json`**读取最新版本元数据，走 `raw.githubusercontent.com/<repo>/main/versions.json` 稳定 URL（带 gh-proxy/ghfast 镜像兜底），与带 tag 的下载源彻底解耦——此前错误地拼 `releases/download/<tag>/version.json`，而 release 资产里根本没有该文件，导致永远显示「版本未知」。`versions.json` 由 `release:ota` 自动维护（`latest` + 最近 20 条历史），含 `version`/`versionCode`/`tag`/`changelog`；候选 URL 全部过白名单，自建源可设 `OTA_VERSION_META_URL` 覆盖（仍需含官方 slug）。

> **「使用预览版引擎」开关**（设置 → 网络与 HTTPS）：打开后管理后端自动拉起 engine 子进程、把规则与默认上游热下发到控制面，并把代理流量切到 engine 数据面；关闭或 engine 不可用时自动降级回 NestJS 内核（响应头 `x-data-plane: engine` 标记走引擎的流量）。状态（进程/健康/版本/规则数/统计）在同一处展示。`ENGINE_BIN` 可指定二进制路径，`ENGINE_LISTEN`/`ENGINE_CONTROL` 可改监听地址，`USE_PREVIEW_ENGINE=1` 可作首次建库初值。

#### 引擎档位能力完整度（以「已实现」为准）

档位注册表 `engine-tiers.ts` 里每个档位都有 `capabilities`（该档**应该**提供什么）和 `implemented`（数据面**现在真的**能执行什么）。两者不一致时不会静默失效——`EngineService.computeDataPlaneBlockers()` 会让相关流量整体回退 NestJS 稳定内核，并在日志与设置页说明原因。**完整能力矩阵、Nest/Rust 动作命名映射（block→deny、passthrough/rewrite→pass+改写字段）见 [docs/engine-capabilities.md](docs/engine-capabilities.md)**，该文档是能力说明的真相源。

| 能力 | rust-lite | rust-balanced | rust-full | nest |
|---|---|---|---|---|
| 规则动作 pass/deny/drop/mock/**redirect** | ✅ | ✅ | ✅ | ✅ |
| 站点路由（Host+路径 → 上游） | — | ✅ | ✅ | ✅ |
| WAF 访问控制（IP 封禁 / 白名单 / CIDR） | — | ✅ | ✅ | ✅ |
| 请求头改写（FULL / JSON_PATH / REGEX / remove） | — | ✅ | ✅ | ✅ |
| 改写步骤 rewriteSteps（确定性：setHeader / removeHeader / jsonPath / regex / setVar / delay） | 回退 | ✅ | ✅ | ✅ |
| 响应体 jsonPath 改写（步骤 `op=jsonPath`，v2.0.0-a9 起缓冲 body + 模板解析 + 重算长度） | 回退 | ✅ | ✅ | ✅ |
| 改写步骤中的脚本步（`op=script`） | 回退 | 回退 | 回退 | ✅ |
| 响应头改写（FULL / JSON_PATH / REGEX / remove） | 回退 | ✅ | ✅ | ✅ |
| 请求体整体替换（`rewriteReqBody`） | 回退 | ✅ | ✅ | ✅ |
| Worker 脚本 / 条件 DSL / passthrough | 回退 | 回退 | 回退 | ✅ |
| 流量落库 / 细粒度统计 | — | ✅ | ✅ | ✅ |

> **回退** = 只要当前配置里存在该项数据，`shouldHandle()` 直接返回 false，这些请求由 NestJS 稳定内核处理，功能不缺失（只是不用 Rust 数据面）。这是刻意的保守设计：宁可慢一点，也不能「标称支持、实际不执行」。
>
> **历史教训**：v2.0.0-a5 及之前，`rule-map.ts` 把 `redirect/rewrite/passthrough` 静默降级成 `pass`，且 `forwardToEngine` 在 NestJS 的 WAF/Worker/改写之前就短路 return——用户配的规则切到引擎后完全不生效（表现为 444 或原样透传）。v2.0.0-a6 补齐 redirect，v2.0.0-a7 补齐 WAF 与请求头改写，v2.0.0-a8 补齐确定性改写步骤（模板变量、setVar 链式生效、延时预算），v2.0.0-a9 补齐响应头改写与请求体整体替换，并加上上述守卫。`ENGINE_DISABLE_BOEYU=1` 可关闭 boeyu 模块验证解耦。

#### 规则匹配引擎（数据面重写第一块）

`packages/engine/src/rules.rs` 是按"数据面"而不是"逐行翻译"重写的第一个模块：

- **不可变快照**：规则编译成 `CompiledRuleSet`，`ArcSwap` 整体替换，读路径无锁；
- **预编译**：glob 加载时编译成 `Regex`；精确/前缀走字符串比较，不进正则；
- **首段索引 + 字面前后缀预筛**：`/api/*`、`/api/*.js` 进 `api` 桶；`*.js` 先比后缀再跑正则；
- **热路径零分配**：路径切片归一化、首段栈上小写、命中缓冲跨请求复用、id 用 `Arc<str>`。

实测（纯匹配，同机）：1000 条规则 TS 约 **220 µs/req**，Rust 约 **2.6 µs/req**（约 85x）；
5000 条规则约 **159x**。索引相对线性扫描在真实分布下 1.8–2.3x，WAF 通配分布下无收益——
这正是"先测量再优化"的依据，详见 [docs/data-plane-migration.md](docs/data-plane-migration.md)。

**语义保真**：`scripts/gen-rule-parity.mjs` 用 TS 实现跑 316 条规则 × 572 条请求生成夹具，
`packages/engine/tests/rule_parity.rs` 逐条比对 Rust 结果；另有测试断言索引与全量扫描结果一致。
命令：`pnpm bench:engine`、`pnpm bench:rules`、`pnpm gen:rule-parity`。

### v1.x：单进程架构（当前生产数据面）

```mermaid
flowchart LR
  CLIENT[客户端 / 设备] -->|HTTP| GW[NestJS 网关<br/>规则引擎 + 反向代理]
  WEB[Vue 3 控制台] -->|GraphQL + HMAC| GW
  GW -->|命中 mock/rewrite| CLIENT
  GW -->|Pages/Workers/未匹配规则<br/>本地处理| CLIENT
  GW -->|未命中或透传<br/>正常 TLS 校验| UP[上游服务]
  GW --> DB[(SQLite<br/>规则 / 流量 / 会话<br/>Pages / Workers)]
```

请求处理顺序：

```
请求 → 保留前缀检查(/_console /health /raw)
     → 站点解析（Host / 端口）
     → Workers 挂载路径执行（flow 钩子：kill 断开 / response 短路 / request.headers 改写）
     → 规则匹配（method + path → 条件 DSL）
     → drop / redirect / block / mock 提前结束
     → 站点上游若是 Page/文件夹 → 本地静态文件回源
     → 未命中站点 → Pages → 默认上游文件夹 → 未匹配站点规则 → 404/兜底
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

## Pages（静态页面）

Page 把一个托管文件夹声明为静态站点根，与规则一起并入路由。在「页面」管理中新建 Page：

| 字段 | 说明 |
| --- | --- |
| `name` | 页面名称（唯一） |
| `folderName` | 绑定的文件管理文件夹名 |
| `routePrefix` | 路由前缀，如 `/docs`；也可填 `example.com/docs`（自动拆分 host 与路径）；留空不参与前缀匹配 |
| `hosts` | 绑定主机，逗号分隔，支持 `*.example.com`；留空=不限主机 |
| `indexFile` | 目录入口文件名，默认 `index.html` |
| `enabled` | 是否启用 |

命中流程：站点解析后，若站点的上游类型设为 `page` 或 `folder`，则直接按 Page / 文件夹在磁盘上查找对应文件返回（不做上游请求）；未命中站点的请求会先按「Host + `routePrefix`」尝试各 Page（多命中取最长前缀），再尝试「默认上游文件夹」。文件读取做严格防逃逸校验，content-type 按扩展名嗅探；≥1MB 的文件走流式回源（`createReadStream().pipe`），不整体占用内存。

## Workers（脚本运行时）

Worker 是一段可挂载到站点路径的 JS 脚本。**脚本 API 对齐 mitmproxy addon 心智模型**（`flow` 对象 + `request`/`response` 钩子）；同时兼容 Cloudflare Workers 风格的顶层 `return`。注入的全局：

| 全局 | 说明 |
| --- | --- |
| `flow` | 本次请求流：`flow.request`（`method` / `url` / `path` / `headers` / `content` / `text`）、`flow.response`（未产生时为 `null`）、`flow.metadata`、`flow.kill()` |
| `flow.request.headers` | 大小写不敏感的 Headers 对象：`get/set/has/delete/entries/toObject` |
| `addEventListener('request'\|'response', fn)` | 注册钩子（也可用 `addListener`），`fn(flow)` 可同步或 async |
| `function request(flow)` / `function response(flow)` | mitmproxy 经典具名钩子写法（顶层声明即自动注册） |
| `env` | 只读配置快照（`Object.freeze`） |
| `KV` | `get(key)` / `put(key, value)` / `delete(key)`，**SQLite 持久化**（重启不丢，上限 200 键、字符串值） |
| `console` | `log` / `info` / `warn` / `error` / `debug`，收集到试运行的「日志」 |
| `Response` | 标准对象：`status` / `headers` / `text()` / `json()` / `arrayBuffer()`，`Response.json(data)` |
| `fetch(url, init)` | 受控出站请求：仅 http(s)、禁私网/回环、3s 超时、512KB 上限（防 SSRF） |

示例（mitmproxy 风格，改写请求头 + 短路回包）：

```js
addEventListener('request', async (flow) => {
  console.log('命中', flow.request.method, flow.request.path);
  flow.request.headers.set('x-rp', '1');
  if (flow.request.path === '/healthz') {
    flow.response = Response.json({ ok: true, from: 'worker' });
  }
  // 也可 flow.kill() 直接断开；或用 await fetch(...) 拉取外部数据
});
```

Worker 绑定的是「Host + 路径」：编辑页可分别填 `hosts`（逗号分隔，支持 `*.example.com`，留空=不限主机）与 `route`（glob，如 `/api/*`），也可直接填 Cloudflare 风格的 `example.com/api/*`（保存时自动拆分）。多命中时取最具体的路由（最长 route）。脚本在 **worker_threads 线程池**中执行，同步重计算不会阻塞主事件循环。

被 `mount` 到路径的 Worker 在请求链中执行：`flow.kill()` 断开、`flow.response` 短路回包、对 `flow.request.headers` 的改写会带入后续规则与上游。在列表里点「试运行」可查看返回值、日志、耗时与完整 flow 快照。每个 Worker 记录 `execCount`、`lastRunAt`，超时毫秒数可在编辑页配置（0=全局默认 2000ms）。

**执行边界**：`node:vm` 沙箱（跑在独立 worker 线程里，超时会回收线程），不注入 `require` / `process` / `Buffer`；`codeGeneration` 关闭（`eval` / `new Function` 不可用）；总超时（默认 2s，可配）覆盖同步死循环与 async 等待；脚本上限 256KB。这套沙箱**面向管理员自写脚本，只防手滑、不防恶意**——不要运行来源不可信的脚本。详见[已知限制](#已知限制)。

## 资源占用

- 侧栏底部常驻 CPU / MEM 两条进度条，每 5s 刷新；Workers 页顶部有完整资源条（CPU、内存、负载、运行时间、平台、Node 版本）。
- CPU 用两次 `os.cpus()` 累计时间差在短窗口内的增量计算；内存优先读 cgroup 限额（容器内显示容器配额，平台标注 `cgroup`），否则回落 `os.totalmem` / `os.freemem` 系统口径。数值供趋势参考，详见[已知限制](#已知限制)。

## 开发

```bash
pnpm -r lint       # eslint + vue-tsc
pnpm -r test       # Node 侧测试（server + web）
pnpm test:engine   # Rust engine 单测 + 集成测试 + TS/Rust 语义对照（cargo test）
pnpm build         # web + server
pnpm build:engine  # Rust engine release 构建（cargo build --release）
pnpm bench:engine  # 规则匹配基准（索引 vs 线性，两种规则分布）
pnpm bench:rules   # TS 规则匹配基准（迁移对照，需先 build server）
pnpm gen:rule-parity # 重新生成 TS→Rust 语义对照夹具（改了 TS 匹配逻辑后必跑）
```

> engine 需要 Rust 工具链（rustc/cargo ≥ 1.70，推荐 rustup）。`pnpm build` 不含 engine，避免无 Rust 环境时卡住 web/server 构建；发版前需另跑 `pnpm build:engine`。

测试覆盖规则匹配、条件 DSL、SSRF、脱敏、二进制还原、响应缓存（含凭证隔离）、流式透传、连接复用、HMAC 鉴权、规则命中轨迹、Pages 路径防逃逸、Workers 沙箱与超时、资源占用等模块；engine 侧覆盖转发/mock/deny/drop、多维统计、模块装配（内置 vs boeyu 独立）。除少量本地 http server 外不依赖数据库与外网。

改了 `prisma/schema.prisma` 之后要新建迁移：

```bash
pnpm --filter server exec prisma migrate dev --name <名字>
```

`prisma migrate deploy` 只应用已有迁移，不会生成新的——生产与 `start.sh` 走的是这条路径。

## 目录结构

```
RouterPlus/
├─ packages/cli/             设备协议 CLI（登录 / 保活 / 踢线）
├─ packages/engine/          v2 核心 engine（Rust + tokio，三层架构数据面）
│  ├─ src/config.rs         启动配置（env + 控制面热下发）
│  ├─ src/proxy.rs          HTTP 转发 + 规则动作（pass/mock/deny/drop）
│  ├─ src/rules.rs          规则匹配引擎（不可变快照/预编译/首段索引/零分配）
│  ├─ src/stats.rs          线程安全统计（全局计数 + 按 host/规则/IP/延迟）
│  ├─ src/module.rs         Module trait（内置 core.* + 独立 boeyu）
│  ├─ src/ipc.rs            控制面（规则下发 / 统计 / 模块快照）
│  ├─ examples/             规则匹配基准（索引 vs 线性）
│  └─ tests/                转发/规则动作集成测试 + TS↔Rust 语义对照
├─ packages/server/
│  ├─ config/protocol.yaml   协议单一事实源（路径、字段、信封）
│  ├─ prisma/                schema + 迁移 + seed
│  └─ src/
│     ├─ proxy/              规则引擎 + 反向代理 + 上游客户端 + Pages/Workers 钩子
│     ├─ rules/              规则匹配、命中轨迹、响应文件、WAF 预设、Page 服务
│     ├─ traffic/            流量记录、脱敏、会话、封禁、Worker 运行时
│     ├─ api-keys/           密钥 + 权限位 + /api/v1
│     ├─ user-policy/        用户策略存储（控制台 / API / ygk 共用）
│     ├─ plugins/boeyu/      客户端专属逻辑（字段表、状态码、身份解析）
│     ├─ gateway/            站点、证书、ACME、监听端口、资源占用
│     ├─ auth/               bcrypt + JWT + HMAC 验签
│     └─ graphql/            code-first schema（含 Pages/Workers/resolver）
├─ packages/web/             Vue 3 + Element Plus + Naive UI + UnoCSS + Monaco
│  └─ src/
│     ├─ views/              各功能页（含 WorkersView / WelcomeView）
│     ├─ ui/                 Naive UI 兼容层（ElMessage 桥接）+ 主题桥接
│     ├─ stores/             Pinia（主题 / 插件状态等）
│     └─ composables/        仓库动态 / 浏览频率等
├─ docs/                     客户端协议、API 密钥、策略字段、部署说明、UI 风格规范
└─ scripts/start.sh          单进程启动（迁移 + 服务）
```

## 已知限制

以下为当前版本仍存在的真实边界。**架构级约束**（明文 HTTP / 单进程单库）由底层形态决定，无法在应用层消除；其余曾列出的限制已在 RP++ 中逐条修复，此处仅保留修复后仍需注意的部分。

**架构约束（无法在应用层消除）**

- **明文 HTTP 是设计前提**：客户端只在服务器地址不是 `https://` 时才跳过证书校验，所以中间层必须是明文。这也是它不适合长期暴露公网的原因。
- **单进程单库**：多副本会各写各的 SQLite，不要水平扩展。Worker 的 KV 虽已持久化到 SQLite，但仍绑定单库、不跨实例共享。v2 三层架构中 engine 是独立进程，但**管理后端仍单实例、SQLite 仍单库**——多进程不解决库的水平扩展问题。
- **WebSocket / 端口代理是一期能力**：升级请求可按规则透传/拒绝/改写（字节级，不解析帧；详见 `docs/design/websocket-rules.md`）；socks5/transparent 端口只做带访问控制的 TCP 转发、不执行 HTTP 规则；transparent 需原生 `SO_ORIGINAL_DST` 支持。HTTP/2 仍只存配置不下发（界面已改为只读的能力说明）。

**仍需注意的行为边界**

- **上游 502 是预期行为**：上游超时或不可达时返回 `{"status":502,"msg":"upstream_error"}`，如实反馈而非伪造成功。
- **命中轨迹只对新记录生效**：升级前写入的历史流量没有 `matchedRules` 字段，面板会标注为「旧记录」。
- **响应体只有两条通路**：不需要读 body 的非 JSON 响应（SSE / 文件 / 图片 / 视频 / octet-stream）**边收边发**，不落完整 body，流量详情里只有前 64KB 预览与真实总字节数；JSON 以及被 rewrite/条件引用的响应走缓冲通路，受 `PROXY_MAX_RES_BYTES`（默认 64MB）限制。Pages 的静态文件不受此限（≥1MB 走流式）。
- **缓存只服务匿名 GET**：站点开启响应缓存后，带 `Authorization` / `Cookie` 的请求、响应带 `Vary` 的、请求声明 `no-store`/`no-cache` 的一律不进缓存。
- **控制台 API 需要 HMAC 签名**：用 `curl` 直接调 `/graphql` 会返回 401。脚本化调用请参考 `src/auth/hmac.middleware.ts` 的签名协议，或临时设 `HMAC_ENFORCE=0` 排障。
- **Workers 沙箱只防手滑、不防恶意**：脚本在独立 worker 线程的 `node:vm` 中执行，不注入 `require` / `process` / `Buffer`，`codeGeneration` 关闭，总超时可配（默认 2s）。支持 async 与受控 `fetch`（禁私网、3s、512KB），但没有定时器/文件系统，也不是完整 Node 运行时——请只运行自己写的脚本。
- **Workers 无跨实例共享**：KV 已持久化（单库内重启不丢，上限 200 键、字符串值），但多副本部署时不共享；`fetch` 与钩子均受超时约束。
- **Pages 仅做静态文件**：不提供 SSR、目录浏览或模板渲染；入口文件由 `indexFile` 指定；asset 平铺在 `data/rule-assets`，按 `folderName` + 文件名两级查找。大文件（≥1MB）已改为流式回源，不整体读入内存。
- **未匹配站点规则支持独立 action + 条件 DSL**：可使用 `action`（`mock` / `block` / `redirect` / `passthrough`）、`condition`（与规则引擎同款条件 DSL）、`status` / `body` / `headers`；**但不执行 rewrite 步骤链**（那类改写请用正式规则）。解析失败会记录警告并继续走默认兜底。
- **首页仓库动态依赖外网（已加本地缓存兜底）**：通过 GitHub 公开 API 拉取 Release / Commit，离线或限流时回退到 localStorage 中上次成功的结果（24h 有效），连缓存也没有才显示空态；不涉及任何 token。
- **IP 归属：本地库盲区走云端（已修复）**：优先 ip2region 本地库，盲区按 /24 网段复用或走 ipwho.is 云端查询，失败静默降级为 `null`（属地显示为空），不会阻塞流量落库；可用 `IP_GEO_REMOTE=0` 只保留本地库。
- **资源占用为近似值（已加容器感知）**：CPU 为短窗口采样增量；内存优先读 cgroup 限额（容器内显示容器配额），否则用系统口径。数值仅供趋势参考，不作为精确计量。

## 许可

GPL 3 License
