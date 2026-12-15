# RouterPlus++ (RP++)

RouterPlus++（RP++）是一个自托管的流量代理与改写网关，附带流量观测。它在本机接收 HTTP/HTTPS 请求，按规则改写或拦截，再转发给上游；每个请求的分阶段耗时、命中了哪条规则、实际执行了什么，都会记录下来。数据存在单个 SQLite 文件里，不依赖外部服务。

主要提供这些能力：按 host + 路径匹配规则改写请求/响应、mock 应答、拦截或跳转；把文件夹当作静态站点挂到路由上（Pages）；用 JavaScript 钩子在请求链里做自定义处理（Workers）；在流量面板里回看原文与耗时。

> **使用边界**：这是给自有设备与自有账号做协议联调、故障注入和流量分析用的实验工程。规则改写只发生在你部署的这一层，代理到上游始终走正常 TLS 校验。请勿用于绕过他人的设备管理策略。

- 项目地址：<https://github.com/fzsz-mrjiang32/RouterPlus>
- 当前版本：**v2.0.0-b3**（整型版本号 `versionCode=117`，OTA 按此判断新旧）。后端已整体切换为 **Rust 五进程**（`rp-bootstrap` / `rp-sqlite` / `rp-engine` / `rp-panel` / `rp-static`），`pnpm start`（= `bash scripts/start.sh`）直接由 `rp-bootstrap` 拉起；旧 NestJS 实现归档在 [`archive/`](archive/README.md)，不参与构建与启动。
- 一键部署见下方[部署](#部署)，完整 OTA 步骤见 [docs/deployment.md](docs/deployment.md)，界面规范见 [docs/ui-style.md](docs/ui-style.md)，发版流程与文案格式见 [docs/release-process.md](docs/release-process.md)
- 迁移状态与逐模块对照见 [docs/rust-rewrite.md](docs/rust-rewrite.md)（已迁移 / 未迁移清单）；Nest 时代的引擎档位对照 [docs/engine-capabilities.md](docs/engine-capabilities.md) 已作为历史资料保留

> **迁移状态（v2.0.0-b3）**：后端已是 Rust 五进程，NestJS 源码归档不再运行。数据面已覆盖站点路由、规则（`block` / `redirect` / `mock` / `proxy` 改写）、WAF、封禁（连接级 + nftables 内核态 + 异常行为自动封禁）、TLS 终止、响应缓存（CDN 规则 / Vary / SWR）与流量统计；控制面覆盖控制台全部页面（GraphQL 兼容层 + REST）、证书 / ACME、OTA。**尚未在 Rust 数据面实现**：改写步骤链、Pages / Workers 运行时、WebSocket 代理、集群与节点同步、多用户 / API Key / 用户策略——这些功能的界面与配置仍保留，但当前不会执行，详见 [docs/rust-rewrite.md](docs/rust-rewrite.md) 第 7 节。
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

- 控制台 API 用会话令牌鉴权（`Authorization: Bearer` 或 HttpOnly `rp_token` cookie），会话存库、可单条注销；`/graphql` 与 `/api/*` 未带有效令牌一律 401。登录接口保持与旧前端同形（返回 `signKey` 供前端兼容），服务端不再要求 HMAC 验签
- OTA 信任链：更新源必须落在 GitHub / gh-proxy 等权威域名（`isTrustedOtaSource`，权威 slug `fzsz-mrjiang32/RouterPlus`），`update.sh` / `project.b64` 的 sha256 与 manifest 逐一对齐；脚本落在数据目录私有子目录（0700/0600）执行，不再使用 `/tmp`。**已不再使用 manifest 签名**——历史私钥在多变环境里不可用，改为权威源白名单 + 哈希一致性
- 出站 URL 强制同 origin + 同路径前缀，`../` 越界直接拒绝（SSRF）
- 站点响应缓存**只服务匿名 GET**：带 `Authorization` / `Cookie`、响应带 `Vary`、请求声明 `no-store`/`no-cache` 的一律绕过（修复跨用户串号）
- 代理请求体默认 32MB、上游响应体默认 64MB 硬上限，超限即断，防内存打爆
- 入库脱敏两个**独立开关**（设置 → 安全，默认都关）：请求体脱敏（`maskSensitiveBody`）、请求头脱敏（`maskSensitiveHeaders`）。关闭时 `authorization` / `cookie` 原文落库——这是按令牌追踪用户的前提；打开后一律替换为 `***`，同时令牌只存哈希，追踪能力不变
- 管理端口令加盐哈希存储（兼容旧库导入的 bcrypt 哈希），显式配置 `ADMIN_PASSWORD` 时以配置为唯一有效口令；未配置时首次启动生成随机口令写入 `data/admin-password`（0600）
- 可信代理白名单、CORS 白名单均在「设置 → 安全」可视化配置、即时生效；`/events` 本机免认证默认关闭
- **Under Attack 应急模式**：遭遇 CC 洪泛时在「设置 → 安全」一键开启全局每 IP 限流，超限直接 429、不进规则匹配、不落流量正文；管理员白名单 IP 豁免，重启自动关闭。详见 [docs/under-attack.md](docs/under-attack.md)

## 快速开始

需要 **Rust 工具链（cargo ≥ 1.70，推荐 rustup）**、**Node.js ≥ 20** 与 **pnpm**（Node 只用于构建控制台前端）。整套东西在树莓派 4 级别（1–2 GB 内存）即可常驻。

```bash
pnpm install
cp .env.example .env
# 编辑 .env：至少改 ADMIN_PASSWORD（留空则首次启动生成随机口令到 data/admin-password）
pnpm build          # 构建控制台前端 → packages/web/dist
pnpm build:rust     # cargo build --release → rust/target/release/rp-*
pnpm start          # = bash scripts/start.sh → rp-bootstrap 拉起五个进程，默认 8080
```

打开 `http://<机器IP>:8080/_console/`，用 `ADMIN_PASSWORD` 登录。控制台与静态资源都经引擎的 `/_console` 前缀反代进 `rp-panel` / `rp-static`，对外只暴露引擎端口。

开发模式：

```bash
pnpm dev:web        # 5173，Vite 把 /_console、/health 代理到 127.0.0.1:8080
# 后端热迭代：直接跑二进制，读 rust/rp.json 或 RP_CONFIG 指定的配置
cd rust && cargo run -p rp-bootstrap -- run
```

> **默认上游的变化（RP++）**：运行期默认上游由「设置 → 网络 → 默认上游文件夹」承载——把文件管理里的某个文件夹设为默认上游，未命中站点的请求会先从这个文件夹回源。未命中站点时的回包规则可在「设置 → 网络 → 未匹配站点规则」以 JSON 编辑。

## 配置

`.env` 统一放在仓库根目录，由 `scripts/start.sh` 读取并生成运行配置 `data/rp.runtime.json`（`RP_CONFIG` 可覆盖），再交给 `rp-bootstrap`。改端口 / 目录 / 口令需要重启；其余业务配置（上游、规则、站点、封禁方式、采样率、更新源等）存库，在控制台设置页保存后由事件广播热推给引擎，无需重启。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` / `RP_ADMIN_PASSWORD` | 空 | 控制台口令。留空 = 首次启动生成随机口令写入 `<数据目录>/admin-password`（0600）；显式设置后为唯一有效口令（同时清掉旧库导入的 bcrypt 哈希） |
| `HTTP_PORT` / `PORT` | `8080` | 引擎明文端口（平台注入的 `PORT` 优先）；面板 / 静态 / 管理面顺延 `+1/+2/+3` 且只绑环回 |
| `HTTPS_PORT` / `TLS_ENABLED` | `8443` / `1` | 引擎 TLS 端口；`TLS_ENABLED=0` 关闭。`.env.example` 里写的是 443（绑定低端口需要 root） |
| `CONSOLE_PATH` / `RP_CONSOLE_PATH` | `/_console` | 控制台挂载前缀（经引擎反代到面板与静态）；改后需重启 |
| `DATABASE_URL` | `file:./data/rpplus.db` | 仅用于定位**旧 Prisma 库**（相对路径按旧约定以 `packages/server/prisma` 为基准）。新库固定为 `<RP_DATA_DIR>/routerplus.db`；旧库存在时 `rp-sqlite` 首次启动自动导入，结果记在 `meta.legacy_imported`，重复启动不重复导入 |
| `RP_DATA_DIR` / `RP_RUN_DIR` | `./data` / `./run` | 数据目录（库、初始口令、证书、运行配置）与运行目录（pid、socket） |
| `RP_BAN_KERNEL` | `1` | 内核态封禁（nftables）；没有 `nft` / `CAP_NET_ADMIN` 时自动降级为仅用户态丢弃 |
| `RP_BAN_WHITELIST` | 空 | 逗号分隔的 CIDR 白名单（库内白名单之外的静态补充） |
| `RP_CACHE_MAX_ENTRIES` / `RP_CACHE_MAX_BODY_BYTES` | `200` / `524288` | CDN 响应缓存条目上限与单条响应体上限 |
| `RP_TRAFFIC_LOG_SAMPLE_RATE` | `0.01` | 流量明细采样率（0~1；`1` = 全量落库，控制台可热改） |
| `RP_LOG_LEVEL` | `info` | 日志级别 |
| `OTA_BASE_URL` / `OTA_SHARE_CODE` | 空 | 在线更新源；也可在「设置 → 网络与 HTTPS」改，存库即时生效 |
| `OTA_TRUSTED_REPOS` | `fzsz-mrjiang32/RouterPlus` | 权威源里允许的仓库 slug（逗号分隔）；fork 自建发布时改成自己的 |
| `OTA_VERSION_META_URL` | 空 | 覆盖应用内「检查更新」读取的 `versions.json` 地址（仍需含官方 slug） |

> `RP_CONFIG` 可指向自定义运行配置（`rust/rp.example.json` 是完整字段示例）；`scripts/start.sh` 默认生成的配置里，面板与静态只监听 `127.0.0.1`，对外只有引擎。

## 部署

单机部署，不需要 Docker、Redis 或任何数据库服务。五个进程都在本机，由 `rp-bootstrap` 编排。

```bash
# 首次
pnpm install && cp .env.example .env   # 改 ADMIN_PASSWORD（可选改端口）
pnpm build && pnpm build:rust
pnpm start
```

`scripts/start.sh` 负责解析 `.env`、定位旧库路径、生成 `data/rp.runtime.json`，然后 `exec rp-bootstrap run` 拉起 sqlite → engine → panel → static。云平台注入 `PORT` 时会自动采用。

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

备份就是复制 `data/` 目录：`data/routerplus.db`（配置 / 规则 / 流量 / 会话 / 证书元数据）+ `data/tls/`（证书私钥）+ `.env`。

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

`update.sh` 的执行顺序：下载 → 校验哈希 → 备份 → 解包到暂存目录 → 覆盖（保留 `.env` 与 `data/`）→ 重启 → 健康检查，任一步失败自动回滚。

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

### 五进程结构

后端是 `rust/` 下的五个二进制，由 `rp-bootstrap` 编排。**对外只有 `rp-engine`** 监听公网端口；控制台（`rp-panel`）与静态资源（`rp-static`）只绑 `127.0.0.1`，统一经引擎按 `CONSOLE_PATH`（默认 `/_console`）反向代理进来。

```mermaid
flowchart TB
  CLIENT[客户端 / 设备] -->|HTTP :8080 / HTTPS :8443| ENG[rp-engine<br/>数据面：站点路由 / 规则 / WAF / 缓存 / TLS 终止 / 封禁]
  BROWSER[浏览器控制台] -->|/_console/...| ENG
  ENG -->|/_console/api·auth·graphql·…| PANEL[rp-panel<br/>127.0.0.1 控制面 REST + GraphQL 兼容层]
  ENG -->|/_console/assets·…| STATIC[rp-static<br/>127.0.0.1 前端产物]
  ENG -->|Unix socket RPC| DB[(rp-sqlite<br/>唯一写库进程)]
  PANEL -->|Unix socket RPC| DB
  ENG -->|透传 正常TLS校验| UP[上游服务]
  BOOT[rp-bootstrap<br/>编排 / 探测 / 重启 / 信号] -.-> ENG & PANEL & STATIC & DB
```

| 进程 | 监听 | 职责 |
| --- | --- | --- |
| `rp-bootstrap` | — | 读 `RP_CONFIG`、按序拉起四个子进程（sqlite 必须先就绪）、崩溃自动重启、转发信号、维护 pid |
| `rp-sqlite` | `run/sqlite.sock` | 唯一写库进程：SQLite（WAL）+ 业务 CRUD / 统计 RPC、旧 Prisma 库一次性导入、备份与清理 |
| `rp-engine` | `0.0.0.0:$HTTP_PORT`（8080）、`0.0.0.0:$HTTPS_PORT`（8443，可关）、`127.0.0.1:$ADMIN_PORT`（`/health` `/metrics` `/bans` `/status`） | 数据面：站点路由、规则动作、WAF、响应缓存、TLS 终止、封禁闸门（连接级 + nftables 内核态）、`/_console` 反向代理面板与静态 |
| `rp-panel` | `127.0.0.1:$PANEL_PORT` | 控制面：`/api/*`、`/auth/*`、`/graphql` 兼容层、证书 / ACME、会话与口令校验 |
| `rp-static` | `127.0.0.1:$STATIC_PORT` | 前端产物（`packages/web/dist`）静态服务，ETag / 304 |

- **端口约定**：引擎占对外端口，面板 / 静态 / 管理面顺延 `+1 / +2 / +3`（`scripts/start.sh` 里由 `HTTP_PORT` 推导）。
- **控制台入口**：`http://<host>:$HTTP_PORT/_console/`。`/_console` 本身 302 到带斜杠的入口；`/_console/api|auth|graphql|…` 转面板，其余路径转静态服务；`/health` 与 `/api/health` 由引擎直接应答（含产品版本与版本号）。
- **唯一写库**：面板与引擎都不直接打开 SQLite，全部走 `rp-sqlite` 的 Unix socket RPC；数据变更通过事件广播（如 `ban.changed`、`config.changed`）热推给引擎，毫秒级生效、无需重启。
- **旧库迁移**：`start.sh` 解析 `.env` 的 `DATABASE_URL` 得到旧 Prisma 库路径，写进 `sqlite.legacy_db_path`；`rp-sqlite` 首次启动一次性导入，结果记在 `meta.legacy_imported`。
- **版本体系**：`version.json` 的 `version`（展示，如 `2.0.0-b3`）+ `versionCode`（整型，如 `117`）双字段；**OTA 只按 `versionCode` 判断新旧**。`/health`、`manifest.json`、`update.sh` 重启校验均带 `versionCode`。
- **应用内检查更新**：关于页「检查更新」从仓库根目录 `versions.json` 读取最新版本元数据（`raw.githubusercontent.com/<repo>/main/versions.json`，带 gh-proxy / ghfast 镜像兜底），`versions.json` 由 `release:ota` 自动维护。

> 旧 NestJS 单进程实现（控制面 + 数据面 + 引擎档位切换）已归档到 [`archive/`](archive/README.md)，不参与构建与启动；历史设计文档 [docs/rust-rewrite.md](docs/rust-rewrite.md)、[docs/engine-capabilities.md](docs/engine-capabilities.md)、[docs/data-plane-migration.md](docs/data-plane-migration.md) 保留作记录。

### 数据面请求流程

```
请求 → 连接级封禁闸门（accept 后、TLS/HTTP 解析前；status403 或直接丢弃）
     → 控制台 / 健康检查？是 → 反代到面板或静态服务（不进规则、WAF、缓存与统计）
     → 异常检测 / 限流（阈值触发即自动封禁并返回 429）
     → 站点匹配（Host / serverNames，未命中时回退无 serverNames 的站点）
     → 规则匹配（method + 路径前缀，按路径长度优先）：block / redirect / mock / proxy 改写
     → WAF（IP、路径、关键字等，命中 block 时联动异常检测）
     → CDN 响应缓存（仅匿名 GET、无凭证、未声明 no-store/no-cache；支持规则化键 / Vary / SWR）
     → 回源（上游 TLS 校验，连接复用；失败返回 502 与真实原因）
     → 写统计（分钟聚合）与流量明细（按采样率落库：IP / 方法 / Host / 路径 / 状态 / 字节 / 耗时 / 站点 / 是否被拦截 / UA）
```

> **数据面现状**：Rust 引擎按 `matchMethod` + `matchPath` 前缀匹配（先匹配更长的路径），动作执行 `block` / `redirect` / `mock` / `proxy`（改写上游地址）。下文提到的通配、条件 DSL 与 `rewriteSteps` 是旧 Nest 实现的语义，界面与配置仍保留，但当前数据面不会执行。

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

> **数据面现状**：Pages 的页面管理与配置保留，但 Rust 数据面尚未实现本地文件回源（请求仍走站点上游或 404），见[已知限制](#已知限制)。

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

> **数据面现状**：Workers 的脚本编辑、试运行与配置保留，但 Rust 数据面没有 JS 运行时，尚未执行 Workers（请求按无 Worker 处理），见[已知限制](#已知限制)。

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

- 控制面从 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/uptime` 读系统口径的 CPU、内存、负载与运行时间，供侧栏进度条与系统信息页展示（`resourceUsage` GraphQL 字段）。
- 五个进程均为常驻小进程（Rust 二进制，无运行时 GC）；数值为系统整体口径，仅供趋势参考，详见[已知限制](#已知限制)。

## 开发

```bash
pnpm -r lint       # eslint + vue-tsc
pnpm -r test       # 前端等 Node 侧测试
pnpm test:rust     # cargo test --workspace（Rust 五进程单测 + 集成测试）
pnpm build         # 构建控制台前端 → packages/web/dist
pnpm build:rust    # cargo build --release → rust/target/release/rp-*
bash rust/scripts/e2e.sh debug   # 起整套五进程 + 模拟上游的端到端冒烟（16 步断言）
```

- 后端需要 Rust 工具链（rustc / cargo ≥ 1.70，推荐 rustup）；前端需要 Node ≥ 20 与 pnpm。
- 只跑后端：`cd rust && cargo run -p rp-bootstrap -- run`（读 `rust/rp.json` 或 `RP_CONFIG` 指定文件，字段示例见 `rust/rp.example.json`）。
- 前后端联调：`pnpm dev:web`（5173，Vite 把 `/_console`、`/health` 代理到 `http://127.0.0.1:8080`）。
- 端到端冒烟默认用 debug 产物：`cd rust && cargo build --workspace` 后 `bash scripts/e2e.sh debug`；发版前用 `release` 跑一遍。
- 改数据库结构：直接改 `rust/crates/rp-sqlite/src/db.rs` 里的幂等建表语句（`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE`），旧 Prisma schema 与迁移已随 `archive/server` 冻结。
- 测试覆盖：封禁表 / 白名单 / 内核 nftables 同步、TLS 与证书热加载、响应缓存（命中 / 凭证绕过 / Vary / SWR）、流量落库与筛选、GraphQL 兼容层、控制台反代、启动编排与崩溃自愈、静态服务路径防逃逸等；除本机临时进程外不依赖数据库服务与外网。

## 目录结构

```
RouterPlus/
├─ rust/                       后端（Rust 五进程，唯一在跑的架构）
│  ├─ crates/rp-bootstrap/     进程编排（拉起 / 探测 / 重启 / 信号 / pid）
│  ├─ crates/rp-sqlite/        唯一写库进程：SQLite + 业务 CRUD / 统计 RPC + 旧库导入 + 备份
│  ├─ crates/rp-engine/        数据面：代理 / 规则 / WAF / 缓存 / TLS / 封禁 + /_console 反代
│  ├─ crates/rp-panel/         控制面：REST + GraphQL 兼容层 + 证书 / ACME + 会话
│  ├─ crates/rp-static/        前端产物静态服务（ETag / 304）
│  ├─ crates/rp-core/          公共库：配置 / 封禁模型 / nftables / TLS / ACME / RPC / 加解密
│  ├─ scripts/e2e.sh           五进程端到端冒烟
│  └─ rp.example.json          运行配置示例
├─ packages/web/               控制台前端（Vue 3 + Element Plus + Naive UI + UnoCSS + Monaco）
│  └─ src/                     各功能页 / 兼容层 / Pinia / composables
├─ archive/                    已退役实现（只读参考，不参与构建）：旧 NestJS 后端、旧预览引擎、旧启动脚本
├─ docs/                       协议、API 密钥、部署、UI 规范、设计文档（含历史迁移文档）
├─ scripts/                    启动（start.sh）、部署 / OTA、打包、迁移与修复脚本
└─ fixtures/                   测试夹具
```

## 已知限制

以下为当前版本仍存在的真实边界。**架构级约束**（明文 HTTP / 单进程单库）由底层形态决定，无法在应用层消除；其余曾列出的限制已在 RP++ 中逐条修复，此处仅保留修复后仍需注意的部分。

**架构约束（无法在应用层消除）**

- **明文 HTTP 是设计前提**：客户端只在服务器地址不是 `https://` 时才跳过证书校验，所以中间层必须是明文。这也是它不适合长期暴露公网的原因。
- **单库单写者**：数据面 / 控制面 / 静态已拆成独立进程，但**写库只有 `rp-sqlite` 一个进程、SQLite 仍单库**——多副本会各写各的库，不要水平扩展。
- **WebSocket / 端口代理是一期能力**：升级请求可按规则透传/拒绝/改写（字节级，不解析帧；详见 `docs/design/websocket-rules.md`）；socks5/transparent 端口只做带访问控制的 TCP 转发、不执行 HTTP 规则；transparent 需原生 `SO_ORIGINAL_DST` 支持。HTTP/2 仍只存配置不下发（界面已改为只读的能力说明）。

**仍需注意的行为边界**

- **上游 502 是预期行为**：上游超时或不可达时返回 `{"status":502,"msg":"upstream_error"}`，如实反馈而非伪造成功。
- **命中轨迹只对新记录生效**：升级前写入的历史流量没有 `matchedRules` 字段，面板会标注为「旧记录」。
- **流量明细只记基础字段**：新数据面的明细是 IP / 方法 / Host / 路径 / 查询串 / 状态 / 字节 / 耗时 / 站点 / 是否被拦截 / UA；旧版才有的「命中规则轨迹」「请求响应预览」字段在新数据面不再写入。
- **缓存只服务匿名 GET**：站点开启响应缓存后，带 `Authorization` / `Cookie` 的请求、响应带 `Vary` 的、请求声明 `no-store`/`no-cache` 的一律不进缓存。
- **控制台 API 需要会话令牌**：`curl` 直接调 `/graphql` / `/api/*` 会返回 401。先 `POST /_console/api/auth/login`（或 `/_console/auth/login`）拿 token，带 `Authorization: Bearer <token>` 或 `rp_token` cookie。
- **Workers / Pages 运行时尚未迁移到 Rust 数据面**：界面、配置与库表都在（可增删改），但当前数据面不会执行 Workers 脚本、也不会按 Pages 配置回源本地文件——这些请求会走站点上游或返回 404。旧实现保留在 `archive/server` 供参考。
- **Pages 仅做静态文件**：不提供 SSR、目录浏览或模板渲染；入口文件由 `indexFile` 指定；asset 平铺在 `data/rule-assets`，按 `folderName` + 文件名两级查找。大文件（≥1MB）已改为流式回源，不整体读入内存。
- **首页仓库动态依赖外网（已加本地缓存兜底）**：通过 GitHub 公开 API 拉取 Release / Commit，离线或限流时回退到 localStorage 中上次成功的结果（24h 有效），连缓存也没有才显示空态；不涉及任何 token。
- **IP 归属：本地库盲区走云端（已修复）**：优先 ip2region 本地库，盲区按 /24 网段复用或走 ipwho.is 云端查询，失败静默降级为 `null`（属地显示为空），不会阻塞流量落库；可用 `IP_GEO_REMOTE=0` 只保留本地库。
- **资源占用是系统口径近似值**：CPU / 内存 / 负载直接读 `/proc`，不区分容器配额；数值仅供趋势参考，不作为精确计量。

## 许可

GPL 3 License
