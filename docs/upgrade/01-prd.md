# RouterPlus 重大升级 · 产品需求文档

- 文档版本：v1（2026-12-27）
- 适用代码：`neo-2.0.0-a16`（`version.json`，`versionCode = 216`，最新提交 `c24b8ba`）
- 调研范围：`frontend/src`（视图/布局/组件 5377 行，14 个视图）、`backend/src`（管理面与数据面）、`capabilities.yaml`、`docs/*.md`
- 本轮范围：压测与漏洞检测（产品侧只给验收口径，执行归架构师/QA）、UI 重大升级、交互逻辑修复、文案去 AI 味
- 本文只写需求与设计规格，不含业务代码改动

> **主理人事实校对（2026-12-27，实施以此为准）**
> 1. `cert.acme` 已在 `neo-2.0.0-a16` 实现为 `implemented`（`capabilities.yaml:575-583`，e2e `acme_issues_certificate_via_http01`，`POST /api/certs/acme` 发起、`GET /api/certs/acme` 查状态）。PRD 第 100 行与 §5.1 表格中「ACME 已 retired」的表述过时：ACME HTTP-01 可用，前置条件是 `tls_listen` 已配置且域名 80 端口可从公网访问；**没有到期自动续期**。向导第 3 步可把 ACME 作为可选项（和自签并列），文案不得承诺自动续期。
> 2. 其余事实（Host 冲突、TLS 仅配置文件、viewer 无约束、移动端入口缺失等）已逐条对照代码，成立。

---

## 0. 项目信息

| 项 | 内容 |
| --- | --- |
| Language | 中文 |
| Programming Language | Vite + Vue 3 + Naive UI + UnoCSS（现有技术栈，不换） |
| Project Name | `routerplus_site_builder` |
| 原始需求 | 「现在我们需要对他进行重大升级……先开始压测并检测漏洞，并对 UI 进行重大升级，交互逻辑进行修复，UI 文案去 AI 味。其实我们的目标是做一个本地部署的类似 Cloudflare 的建站工具。」 |
| 现状定位 | 流量控制台（登录副标题直接写着「自托管流量控制台」，`frontend/src/views/LoginView.vue:44`） |
| 目标定位 | 本地部署的建站平台：一个域名 + 一台机器 + 一个二进制，从「建站」到「上线」再到「看流量」在同一个控制台里闭环 |

---

## 1. 产品定位与目标用户

### 1.1 定位转变

现在的控制台是给「已经懂 nginx 的人」写的参数式界面：概念密度高（上游协议/主机/端口/基础路径/监听端口/缓存 TTL 一次全摊开，`SitesView.vue:189-229`），首屏是宿主机指标（`DashboardView.vue:42-56`），导航是能力清单（`layouts/nav.ts:31-66`）。用户要的是「我这台机器上有个网站」，产品得从「参数面板」改成「建站流程」。

两种定位的具体差别：

| 维度 | 现在（a16） | 目标 |
| --- | --- | --- |
| 首屏回答什么 | 这台机器的 CPU、内存、数据库忙等（`DashboardView.vue:42-56`） | 我有哪些站、哪些能访问、哪些还没配好 |
| 建站路径 | 站点列表 → 弹窗 9 个字段 → 保存 → 停在列表（`SitesView.vue:77-92`） | 站点列表 → 建站向导 5 步 → 结束页给出「打开」「看流量」「查证书」 |
| 静态站入口 | 全局导航「Pages」（`nav.ts:46`），与站点无关 | 站点作用域内的「页面」页 |
| 证书 | 全局面板，手工填域名（`CertsView.vue:49-62`） | 从站点上下文发起，域名自动带入 |
| 全局设置 | 藏在 `/sites/0/settings` 这个伪站点里（`router/index.ts:35`） | 独立的「设置」一级入口 |

### 1.2 三类核心用户与首要任务

**A. 个人站长（主用户）**：一台 VPS 或家里的机器，跑一个博客、一个文档站或一个练手项目。
首要任务：把域名指过来、把内容放上去、保证 HTTPS 不报红、知道有没有人在刷。

**B. 小团队运维（次主用户）**：给内部系统做统一入口，文档站 + 数个后端服务。
首要任务：一个控制台里管多个站点、批量配规则（封禁、跳转、mock）、查某个请求为什么被拦。

**C. 只读观察者（viewer 角色）**：运维值班、审计。
首要任务：看流量、看证据、看谁被封了；不能误点任何写操作。现状 `viewer` 在界面上没有任何约束（全仓只有 `ProfileView.vue:143` 提示了一句），点击写按钮直接撞 403。

### 1.3 产品级目标（三条，正交）

1. **建得起来**：一个不懂 nginx 的人，从一个空库到「域名有响应、HTTPS 不报警」，不超过 5 步、不看文档。当前这条路要跨 4 个页面、手填 20 多个字段，且没有下一步引导。
2. **看得懂**：每个页面回答一个具体问题，首屏不出现与「我的站」无关的指标；列表不再是裸 ID 与英文枚举（`RequestList.vue:47-48`、`TrafficView.vue:350`）。
3. **点不错**：危险操作有影响面说明、有确认、有 loading；只读账号不会撞到 403；移动端没有死路（当前 `nav.ts:72` 的底栏漏了 3 个入口）。

---

## 2. 核心用户旅程：首次建站 0→上线

以「个人站长 A，拿到一台裸机，域名 `demo.example.com` 已在 DNS 指过来」为例。每步写：用户看到什么、点什么、下一步是什么、当前断点在哪。

### S1 登录

- 看到：登录卡片，标题 RouterPlus，副标题「自托管流量控制台」（`LoginView.vue:43-45`），底部提示随机口令落在 `data/admin-password`（`LoginView.vue:72`）。
- 点：填用户名（默认 `admin`）+ 口令 → 登录（`LoginView.vue:48-68`）。
- 下一步：落到 `/dashboard`（`router/index.ts:13`）。
- **断点 1**：登录成功后会丢上下文。路由守卫会带 `?redirect=`（`router/index.ts:47,49`），但 401 拦截器跳登录页时只写 `#/login`（`api/client.ts:44-49`），会话过期后回不到原来那页。
- **断点 2**：密码栏的 Enter 会触发两次提交——`n-form` 渲染成原生 `<form>` 并绑了 `@submit.prevent`（`LoginView.vue:48`、naive-ui `es/form/src/Form.mjs:137-141`），输入框上又挂了 `@keyup.enter`（`LoginView.vue:61`），`submit()` 内部不判 `loading`（`LoginView.vue:17-31`）。重复请求会白烧一次登录失败配额（默认窗口 5 次，`SettingsView.vue:37`）。**需实测确认**。

### S2 空库的首屏

- 看到：`/dashboard`，6 张 KPI（CPU 使用率、内存占用、数据库忙等、请求数、拦截数、缓存条目，`DashboardView.vue:42-56`）加两张曲线，副标题「最近 24 小时的请求、拦截与进程负载，每 5 秒刷新」（`DashboardView.vue:78`）。**一张 KPI 都不回答「我有没有站」**，也没有任何空状态。
- 点：想建站只能自己发现左侧「站点」（`nav.ts:36`）。
- **断点 3**：空库首屏零引导。0 个站点时应当出现空状态 + 「新建站点」主按钮。

### S3 新建站点

- 看到：站点列表页，副标题「按 Host 把请求转发到上游」（`SitesView.vue:179`），空表（桌面端由 Naive zhCN 出「无数据」，手机端自绘「暂无数据」，`components/ResponsiveTable.vue:57`——两处措辞不一致且都没有引导动作）。
- 点：「新建站点」（`SitesView.vue:183`）→ 弹窗一次要求填 9 项：名称、Host、上游协议、上游主机、上游端口、上游基础路径、监听端口、启用缓存、站点启用（`SitesView.vue:189-229`）。
- 下一步：保存后停在列表（`SitesView.vue:80-88`）。
- **断点 4**：没有校验。表单没有 `:rules`/`:model`（`SitesView.vue:191`），校验全在后端（`backend/src/store.rs:123-139`：名称非空、上游主机非空、协议 http|https、端口 1..65535），用户拿到的是 toast 里的一句话，不是对应字段下方的红字。
- **断点 5**：Host 既没有格式校验，也没有冲突校验。后端只做 trim 与非空（`store.rs:123-139`），而站点快照是按 `id DESC` 排的（`store.rs:44`），Host 匹配是顺序取第一个（`state.rs:60-90`）。后果：**同一 Host 被两个站点声明时，后建的那个静默接管流量**，用户会以为「我建了个备用的」。
- **断点 6**：对首次建站者，「监听端口」「上游基础路径」「缓存 TTL」是干扰项；缓存和站点启用的开关也默认不该出现在第 1 步。
- **断点 7**：保存成功只有一句「站点已创建」（`SitesView.vue:82`），没有任何「接下来配证书/放内容/看流量」的出口。

### S4 进入站点

- 看到：被带回 `/sites/{id}`（站点概览）。注意列表里那个按钮写的是「规则 / WAF」（`SitesView.vue:164`），点进去其实是**站点概览**（`router/index.ts:18-20`），标签与去向不一致，且 WAF 这套东西已经从产品里删掉了（`capabilities.yaml`：`waf.crud` / `waf.save_site_scope` 均 `retired`，`0006` 那步的迁移已 drop `waf_rules`）。同样的问题在「全局规则 / WAF」（`SitesView.vue:182`）——它跳的是 `/sites/0`，也就是全局概览。
- 看到：站点概览只有「规则」「证书」两张卡 + 一条入口信息 + 一张曲线（`SiteDetailView.vue:88-123`），没有「这个站现在能不能访问」「HTTPS 通不通」「最近 24 小时有没有请求」这三个问题的直接答案。
- **断点 8**：站点作用域导航里没有「页面」，也没有「站点设置」（`nav.ts:53-66` 只有概览/规则/证书/流量，`设置` 只在全局解锁）。改这个站点自己的 Host 和上游，只能退回站点列表、再点编辑弹窗（`SitesView.vue:48-64,165`）。**「进入一个站点后改不了这个站点」是本轮 IA 最硬的缺陷。**
- **断点 9**：`设置` 项借了个伪站点 id（`nav.ts:62` + `router/index.ts:35`：`settings → /sites/0/settings`）。用户永远在问「为什么全局设置在站点菜单里」。

### S5 配 HTTPS

- 看到：站点作用域有「证书」（`nav.ts:60`）。列表为空时只是空表，没有提示「这个站点还没有证书」。
- 点：「生成自签证书」→ 弹窗要手填主域名、备用域名、有效天数（`CertsView.vue:143-161`），域名不会自动带出站点的 Host。
- **断点 10**：证书与站点是两套数据模型。证书表只按 `domain` 匹配（`backend/src/admin/certs.rs:26-49`，前端反查也是拿 `serverNames` 去比，`CertsView.vue:34-36`）。站点写 `*.example.com` 通配 Host 时，为具体域名签的证书不会算在这个站点头上，反之亦然；页面上没有任何「这个站点缺证书」的状态。
- **断点 11（硬约束，必须如实告知用户）**：HTTPS 只在 `rp.toml` 配了 `tls_listen` 时才存在（`backend/src/config.rs:17,184-189`；`admin_listen` 更是只允许环回，`config.rs:170-181`）。控制台里没有开关能改它，`PUT /api/settings` 只接受 `trafficSampleRate / consolePath / ui / runtime / attackWhitelist` 五类键（`admin/system.rs:104-112`）。现在这个事实只体现在设置页「关于」一行里：「监听 127.0.0.1:8080 · TLS 关」（`SettingsView.vue:348`）。结论：**建站向导必须把 TLS 监听状态作为第 3 步的前置条件摆出来，否则用户会签一张永远用不上的证书。**
- **断点 12**：ACME HTTP-01 已在 a16 实现（`cert.acme` implemented），但没有到期自动续期，且只有 `tls_listen` 已配置时签出的证书才用得上。所以文案与向导不得暗示「一键自动 HTTPS 并自动续期」；向导第 3 步把 ACME 与自签并列，明确写出前置条件。

### S6 放内容（静态站）

- 看到：站点作用域里没有入口。得切到全局「Pages」（`nav.ts:46`）或「文件」（`nav.ts:45`）。
- 点：Pages 页「绑定域名」→ 填域名、目录（相对 `data/files`）、归属站点、SPA 兜底（`PagesView.vue:150-179`）。目录必须先存在，且要有 `index.html`，否则保存后标「未就绪」（`backend/src/admin/pages.rs:13-51`，前端 `PagesView.vue:121-123`）。
- **断点 13**：Pages 页的空状态写着「先在「文件」页建目录并上传 index.html，再回来绑定域名」（`PagesView.vue:145`），但**只有文字，没有按钮**，也没有「从 Pages 去文件」的跳转。
- **断点 14**：空目录等于 `data/files` 根（`docs/pages.md` 第 1 节：`dir` 空 = 根目录）。用户随手留空，就把所有上传文件一起挂到了域名上，界面不提示。
- **断点 15**：同一个域名同时有站点和 Page 时，**Page 优先，站点永远不再回源**（`docs/pages.md` 第 2 节，`proxy.rs` 顺序）。Pages 保存时对已有站点的 Host 不作任何提示，用户会看到「站点还在列表里，但流量再也不走它」。
- **断点 16**：Pages 行的「打开」把协议写死成 `http://`（`PagesView.vue:131`）。配了证书也照样跳明文。

### S7 上线验证

- 看到：无。控制台里没有「这个站通不通」的任何东西。能看的只有：`/api/system/info` 的 `tlsListen`（`admin/system.rs:52-63`）、某站点最近的流量（`/api/stats/series?site_id=`，`api/index.ts:130-134`）。
- **断点 17（本轮最大缺口）**：没有「验证上线」这一步。用户配完只能自己去外面 curl。而「没有流量」和「访问不通」在控制台上长得一模一样，这个误解会直接吃掉的信任。

### S8 看流量

- 看到：站点作用域「流量」（存在，`nav.ts:61`），按请求/按 IP 双视图，详情抽屉里有匹配链和证据（`TrafficView.vue:319-448`）。
- 本步不需要重做，只需要把裸英文枚举翻成中文（详见 §7）。

### 旅程断点汇总（11 个必须补的环节）

| 编号 | 环节 | 性质 | 归属 |
| --- | --- | --- | --- |
| 3 | 空库首屏无引导 | 界面 | §4-P0-1 |
| 4/5 | 建站无字段校验、无 Host 冲突校验 | 界面 + 后端 | §5、§8 |
| 7 | 建站成功后无下一步 | 界面 | §4-P0-3 |
| 8 | 站点作用域缺「页面」「站点设置」 | IA | §3 |
| 9 | 全局设置藏在 `/sites/0` | IA | §3 |
| 10/11 | 站点与证书没有关联状态；TLS 监听是配置文件级 | 界面 + 后端 | §5 第 3 步 |
| 13/14 | Pages 空状态无动作、空目录风险无提示 | 界面 | §4-P0-5 |
| 15 | Page 与站点同域名的互斥无提示 | 界面 + 后端 | §8 |
| 16 | 「打开」写死 http | 界面 | §6 |
| 17 | 没有上线验证 | 界面 +（可选）后端 | §5 第 4 步 |

---

## 3. 信息架构重排方案

### 3.1 现状清单（对照 `layouts/nav.ts` 与 `router/index.ts`）

全局（`nav.ts:31-50`，两组 8 项）：

| 分组 | 项 | 路由 | 备注 |
| --- | --- | --- | --- |
| 工作区 | 概览 | `/dashboard` | |
| 工作区 | 站点 | `/sites` | |
| 工作区 | 流量 | `/traffic` | 另有 `/sites/:id/traffic` 同组件 |
| 工作区 | 封禁 | `/bans` | |
| 系统 | 账号 | `/users` | |
| 系统 | 文件 | `/files` | |
| 系统 | Pages | `/pages` | |
| 系统 | API Key | `/api-keys` | |

站点作用域（`nav.ts:53-66`，5 项）：概览 / 规则 / 证书 / 流量 /（仅全局作用域可见）设置。
不在导航里：`/profile`（只能从头像菜单进，`AppTopbar.vue:29-32`）。
重定向：`/rules`→`/sites/0/rules`、`/certs`→`/sites/0/certs`、`/settings`→`/sites/0/settings`（`router/index.ts:27,30,35`）。
兜底：`/:pathMatch(.*)*`→`/dashboard`（`router/index.ts:38`）。

### 3.2 问题清单

1. 「建站」被拆散：站点在「工作区」，文件/Pages 在「系统」，两者隔了一个分组。
2. 站点作用域缺「页面」与「站点设置」（见 §2 断点 8）。
3. 全局作用域是个伪站点 `/sites/0`，导航标签叫「全局配置」（`DefaultLayout.vue:40`），入口按钮又叫「全局规则 / WAF」（`SitesView.vue:182`），三处叫法不一致，且按钮跳的是概览。
4. 「系统」这个分组名对用户没有信息量：账号、文件、Pages、API Key 四件事的共性只是「我们不知道放哪」。
5. 手机底栏只给 5 项（`nav.ts:72`），`files` / `pages` / `api-keys` 在 900px 以下**完全不可达**（侧栏 `display:none`，`DefaultLayout.vue:188-190`；顶栏没有更多菜单，`AppTopbar.vue:1-104`）。一个建站工具，手机上不能上传 index.html 也不能绑域名。
6. 「外观」在个人资料页（`ProfileView.vue:113-132`），设置页没有；但主题按钮又在顶栏（`AppTopbar.vue:81-85`）。同一个能力三个入口、零说明。

### 3.3 方案

全局导航改三组 9 项（顺序即用户做事顺序）：

| 分组 | 项 | 路由 | 变更 |
| --- | --- | --- | --- |
| 站点 | 站点 | `/sites` | 保留，改名见下 |
| 站点 | 页面 | `/pages` | 从「系统」移到「站点」，标签 `Pages`→「页面」 |
| 流量 | 概览 | `/dashboard` | 保留 |
| 流量 | 流量 | `/traffic` | 保留 |
| 流量 | 封禁 | `/bans` | 保留 |
| 平台 | 文件 | `/files` | 从「系统」升到「平台」 |
| 平台 | 设置 | `/settings` | **新增**，替代 `/sites/0/settings` |
| 平台 | 账号 | `/users` | 从「系统」升到「平台」 |
| 平台 | API Key | `/api-keys` | 保留 |

站点作用域改 6 项：

| 项 | 路由 | 变更 |
| --- | --- | --- |
| 概览 | `/sites/:id` | 保留 |
| 页面 | `/sites/:id/pages` | **新增**（复用 `PagesView`，按 `siteId` 过滤） |
| 规则 | `/sites/:id/rules` | 保留 |
| 证书 | `/sites/:id/certs` | 保留 |
| 流量 | `/sites/:id/traffic` | 保留 |
| 站点设置 | `/sites/:id/settings` | **新增**（站点自身的 Host/上游/缓存/启停） |

全局作用域（`/sites/0/*`）保留但降级：

- `siteId = 0` 的语义被后端与前端大量依赖（`state.rs` 的兜底、`rules.rs` 的 `site_id IS NULL`、`CertsView.vue:33`、`RulesView.vue:186`），**不删路由**。
- 标签统一为「全局配置」，全局作用域保留 5 项（概览 / 页面 / 规则 / 证书 / 流量；「设置」已上移为一级入口），且只允许从站点列表页的显式按钮进入，不再出现在普通站点菜单里。
- 入口按钮文案改为「全局配置」，并修掉「跳概览却说规则」的问题：按钮直接跳 `/sites/0/rules`（它是配置入口，不是概览入口）。

重定向兼容（不改后端，只补前端）：

| 旧路径 | 新落点 |
| --- | --- |
| `/settings` | 直达一级「设置」（不再是 `/sites/0/settings`） |
| `/sites/0/settings` | 302 到 `/settings` |
| `/rules`、`/certs` | 保持现状 |

移动端（900px 以下）：

- 底栏换成 5 格：`概览 / 站点 / 流量 / 封禁 / 更多`。「更多」打开侧栏抽屉，里面是全局导航全量清单（含 页面、文件、设置、账号、API Key、个人资料）。
- 站点作用域底栏：`概览 / 页面 / 规则 / 流量 / 更多`；「更多」里放证书、站点设置、全局配置。
- 验收：375×667 视口下，任意一级入口 ≤ 2 次点击可达。

### 3.4 新增 / 合并 / 移动 一览

- **新增**：`/settings`（一级）、`/sites/:id/pages`、`/sites/:id/settings`、移动端「更多」抽屉、站点列表的行内「状态」列。
- **合并**：`保存` 语义合并（设置页 6 个分散的保存按钮 → 区块内统一「保存」+ 底部「保存改动」，见 §4-P1）；改口令原先在 `SettingsView.vue:103-113` 与 `ProfileView.vue:72-84` 两处各写一遍、成功提示还不一样，收敛到个人资料。
- **移动**：Pages 从「系统」→「站点」；外观/主题从「个人资料」→ 只保留「设置 → 外观」，顶栏保留快捷切换。
- **删除文案里的**：所有 WAF 字样（`SitesView.vue:164,182`，`ApiKeysView.vue:18,22`）。

---

## 4. UI 重大升级需求

优先级：P0 必须做，P1 本轮尽量做，P2 下轮。每项都带可判定的验收标准。

### P0-1 首屏概览重构

**现状**：`DashboardView.vue:42-56` 的 6 张 KPI 里，3 张是宿主机指标（CPU 使用率、内存占用、数据库忙等），没有站点视角，没有空状态。

**要求**：

1. 首屏自上而下四段：① 待办条（未就绪的站点/缺证书的域名/关闭了 TLS 监听）② 站点状态区（每个站点一行状态：能访问 / 未就绪 / 已停用）③ 流量区（最近 24h 请求数、拦截数、5xx 数、平均耗时 + 主曲线）④ 折叠的「这台机器的负载」（CPU/内存/数据库等待，保留但降级）。
2. 0 个站点时，②③ 换成空状态：一句说明 + 「新建站点」主按钮；不显示 CPU/内存 KPI。
3. 「数据库忙等」改叫「数据库等待」，单位从「次」改成人能读的表述（`DashboardView.vue:55-56` 现在显示 `dbBusy` 次数，含义只有作者看得懂）。

**验收**：

- 空库（`sites` 表为空）时 `/dashboard` 首屏可见空状态与「新建站点」，页面中不出现「CPU 使用率」字样（折叠区需展开才出现）。
- 有 ≥1 站点时，1024×768 首屏内可见「站点状态区」与「请求数 / 拦截数」两个区块，无需滚动。
- KPI 总数 ≤ 6，且不再有单独的「缓存条目」卡（挪进「这台机器的负载」）。

### P0-2 站点列表卡片化 / 状态化

**现状**：纯表格（`SitesView.vue:112-169`），列为 名称 / Host / 上游 / 缓存 / 状态 / 操作；没有搜索、没有排序、没有 HTTPS 状态、没有流量数字；主操作按钮文案错误（§2 断点）。

**要求**：

1. 每行（手机为卡片）显示：站点名、Host 列表（超长省略 + 悬停全量）、来源（上游 `scheme://host:port` 或「静态页面」或「跳转 → 目标」）、HTTPS 状态（有证书 / 无证书 / TLS 未启用）、启用状态、最近 24h 请求数、规则数。
2. Host 冲突时该行打警告标签，悬停说明被哪个站点占着。
3. 主操作改为「打开站点」，跳 `/sites/:id`（概览）。规则入口保留为次级按钮。
4. 顶部提供搜索（按名称/Host）与状态筛选（全部 / 启用 / 停用 / 未就绪）。站点数 ≤ 10 时不显示筛选器。
5. 空状态：标题「还没有站点」+ 一句「一个站点就是一个域名，把它的请求交给上游或这台机器上的文件」+ 主按钮「新建站点」+ 次按钮「从静态页面开始」。

**验收**：

- 站点数 30 个、Host 含通配符时，列表渲染 < 300ms，Host 列不撑破布局（`scrollWidth <= clientWidth`）。
- 任一站点行的「HTTPS」列点击可跳到该站点证书页。
- 手机（375px）下每张卡片操作区独立一行，按钮不被压扁（高度 ≥ 28px）。
- 站点列表不再出现「规则 / WAF」字样。

### P0-3 建站向导（Create Site Wizard）

见 §5 完整规格。验收以 §5 为准。

### P0-4 站点作用域补齐「页面」与「站点设置」

**要求**：

1. `/sites/:id/pages`：复用 `PagesView`，默认按当前站点过滤，列表新增「归属站点」可直接切换，保存时默认 `siteId = 当前站点`。「绑定域名」按钮文案改「给这个站点绑一个页面」。
2. `/sites/:id/settings`：把现在藏在 `SitesView.vue:189-229` 弹窗里的字段搬过来（名称、Host、上游协议/主机/端口/基础路径、缓存开关与 TTL、启停），并补「危险区」（删除站点）。
3. `/sites/:id/pages` 与 `/sites/:id/certs` 空状态都要带动作按钮。

**验收**：

- 进入任一站点，不离开站点作用域即可完成：加页面、换上游、开关缓存、签证书、看流量、删站点，六件事全部可做。
- 站点设置保存后，侧栏（和移动端作用域下拉）里的作用域副标题（Host 列表，`AppSidebar.vue:39`）当场刷新。
- 旧的站点列表编辑弹窗下线（或保留为只读详情），不存在两处都能改同一份字段。

### P0-5 空状态与加载骨架统一

**现状**：6 处各自写 `.empty`（`FilesView.vue:160`、`PagesView.vue:144`、`ResponsiveTable.vue:57`、`TrafficChart.vue`、`RequestList.vue:52`、`IpList.vue:55`），措辞不一致（「暂无数据」vs「无数据」），有 3 处没有动作按钮；加载态只有 `n-spin`（骨架屏 0 处）。

**要求**：

1. 抽出统一的 `EmptyState` 组件：图标 + 一句说明 + 0~2 个动作按钮。
2. `ResponsiveTable` 桌面端接 `#empty` slot，手机端复用同一组件，措辞与按钮一致。
3. 列表首屏首次加载用骨架（3~5 行占位），后续刷新继续用 `n-spin`（避免闪烁）。

**验收**：

- 全部 9 个列表页在空数据下都出现「说明 + 至少一个动作按钮」（账号、API Key 页除外，它们本身就是创建页，允许只有按钮）。
- 桌面与手机的空状态文案逐字相同。
- 首次进入列表页到出现骨架的时间 ≤ 100ms（不出现白屏空白）。

### P0-6 危险操作统一确认

**现状**：删除站点/规则/证书/Page/文件、吊销 Key、解封、改控制台路径，七处各自拼 `dialog.warning`（`SitesView.vue:94-110`、`RulesView.vue:251-269`、`CertsView.vue:80-96`、`PagesView.vue:78-94`、`FilesView.vue:85-101`、`ApiKeysView.vue:84-100`、`BansView.vue:60-76`）。

**要求**：

1. 统一 `ConfirmDanger` 组件，固定三要素：**对象**（名字）+ **影响面**（会一起删掉什么，条数从接口算）+ **不可撤销**的提示。
2. 异步执行期间确认按钮进 loading 且禁用（Naive 的 `useDialog` 会等 promise 但不会自动置 loading，见 naive-ui `es/dialog/src/DialogEnvironment.mjs:62-68`——现在七处都只有 `await`，按钮不变灰，用户能点两次）。
3. 删除**站点**要输入站点名才能提交（影响面最大：规则级联删除，`0001_init.sql:40`；Page 级联删除，`0018_pages_site_scope.sql`）。
4. 改控制台路径（`SettingsView.vue:128-137`）必须二次确认 + 告知「保存后本页立即失效，请用新路径重新打开」。

**验收**：

- 删除确认里的条数与实际删除数一致（规则 N 条、页面 M 条），且明确写出「证书不会一起删除」（证书表没有 site_id，`admin/certs.rs` 只有 domain）。
- 确认按钮点击后 200ms 内进入 loading；loading 期间再点不会发第二个请求（用 Network 面板验证只有一次 DELETE）。
- 修改控制台路径后，页面提示新地址并给出「跳转到新地址」按钮，不出现静默 404。

### P0-7 只读角色（viewer）可见性

**现状**：`auth.role` 只在顶栏显示「只读」（`AppTopbar.vue:27`）和个人资料里提示一次（`ProfileView.vue:143`）。所有写按钮照常可点，点了才吃 403。

**要求**：全局注入 `canWrite = auth.role === 'admin'`；写操作按钮置灰并带 `title="只读账号不能修改"`，表单可看不可改（`disabled`），危险操作入口隐藏。

**验收**：以 `viewer` 登录，控制台内不存在任何能触发 4xx 的写请求（用 Network 记录验证：除 GET 外请求数为 0）。

### P0-8 移动端导航可达性

见 §3.3 移动端段。**验收**：375×667 下 5 个一级入口 + 站点作用域 6 个入口全部可达（≤ 2 次点击）；底栏不遮挡最后一行内容（`padding-bottom: var(--dock-h)`）。

### P1-1 证书页状态化

- 每张证书显示：剩余天数分级（>30 天正常 / 30~7 天提醒 / <7 天或已过期警示）、匹配的 Host 数、被哪些站点使用（含通配符匹配）。
- 从站点上下文进入时，域名预填站点第一个 Host，「生成自签证书」一步完成。
- 站点的「无证书」状态在概览与列表都可见；点进去能直达预填好的自签弹窗。
- **验收**：新建一个站点且未签证书，站点概览出现「还没有证书」提示卡，点「生成自签证书」后弹窗域名已填好，提交后提示「已生成，HTTPS 立刻生效」；若 `tlsListen` 为空则改为提示「当前没有开启 TLS 监听，证书签了也用不上」并给出配置说明。

### P1-2 规则页可读性

- 条件列现在是 `ua~sqlmap · country~CN` 的裸枚举拼装（`RulesView.vue:364-371`），改为中文标签 + 值（用 `COND_LABELS`，`RulesView.vue:34-42`）。
- 动作列同样是裸 `block/redirect/mock/proxy`（`RulesView.vue:356-362`），改中文：拦截 / 跳转 / 直接返回 / 改写上游。
- 增加按站点、按动作、按启用状态的筛选；名称搜索。
- **验收**：列表中不出现 `block`、`mock`、`ua~` 这类内部枚举（日志/证据里的原始值不受此约束）。

### P1-3 流量页信息分层

- 详情抽屉已具备（`TrafficView.vue:319-448`），只需把英文枚举翻中文（§7）并把「请求体未采集」改成陈述（不承诺版本）。
- 「按请求 / 按 IP」切换（`TrafficView.vue:271-274`）状态要在刷新后保留（写进 hash query）。
- 抽屉宽度用 `window.innerWidth` 算一次（`TrafficView.vue:36`），无 resize 监听；改为响应式。
- **验收**：拖动窗口从 1400px 到 700px，抽屉宽度跟随变化；刷新页面后筛选条件与模式不丢。

### P1-4 设置页重排

- 拆成 5 组：外观（从个人资料搬来）/ 站点与数据（控制台路径、缓存、证据采集）/ 访问防护（应急防护、白名单）/ 评分与限速（爬虫评分、登录限速）/ 关于。
- 每组底部一个「保存」；页面底部固定「保存改动」条（有脏标记时浮出）。
- 去掉 `:deep(.n-form-item-label) { width: 84px !important; }`（`SettingsView.vue:361`），它违反了项目自己的约定（`styles/base.css:7`「不用 !important」）。
- 改口令从设置页移到个人资料（现在两处都有，见 §3.4）。
- **验收**：设置页从 7 张卡降到 5 组，单一入口不漏字段（`GET /api/settings` 的 5 个键都有对应控件）；页面无 `!important`。

### P2

- 命令面板（⌘K）：跳站点、跳页面、切主题。
- 图表 hover 显示分钟值与数值；导出 CSV。
- 表格列宽/排序记忆（localStorage）。
- 骨架屏在流量页按卡片密度细化。

---

## 5. 建站向导（Create Site Wizard）

形态：`n-modal` 桌面 720px / 手机全屏（按 `base.css:202,263-273` 的弹窗约定扩展），5 步，可后退，步骤条常驻，关闭前若已创建对象要告知。

### 5.1 类型选择（按后端真实能力取舍）

| 选项 | 用户看到 | 实际做的事 | 后端支持 | 结论 |
| --- | --- | --- | --- | --- |
| A 反向代理 | 「把请求转给我的应用」 | 建站点（Host→上游） | `POST /api/sites`（`store.rs:58-83`） | **做** |
| B 静态页面 | 「用这台机器上的文件夹做网站」 | 建目录 + 传 `index.html` + 建 Page | `POST /api/files`、`PUT /api/files/content`、`POST /api/pages` | **做** |
| C 整站跳转 | 「所有请求都跳到另一个地址」 | 建站点 + 一条 `redirect` 规则（`matchPath` 空） | 需要站点占位上游（`store.rs:127-129` 拒绝空 `upstream_host`） | **做，但有前提**：上游用占位值，界面明说「这个站点不回源」 |
| D 自动 HTTPS | 「用 Let's Encrypt 签发」 | 调 `POST /api/certs/acme`（HTTP-01） | `cert.acme` 已 implemented（a16）；需 `tls_listen` 已配置且域名 80 端口公网可达；无自动续期 | **做（可选项）**：与自签并列，前置条件不满足时置灰并写明原因 |

### 5.2 步骤

**第 1 步：选择类型 + 域名**

字段：

- 类型（A/B/C，单选卡）
- 名称（必填，≤ 64，重复时提示但允许）
- Host（必填，可多个，逗号分隔，允许 `*.example.com`）

校验（前端，逐条对应后端语义）：

| 规则 | 说明 | 依据 |
| --- | --- | --- |
| 不能为空 | 向导里必填（后端允许空=兜底站点，向导里堵住，兜底站点改由「高级」入口创建） | `store.rs:123-139` 允许空，故此为前端约束 |
| 不含协议 / 端口 / 路径 | 用户常贴 `https://demo.example.com/` | Pages 侧后端已拒（`docs/pages.md` 第 1 节），站点侧后端**不校验** |
| 小写化 + 去尾点 | 与匹配逻辑一致（`state.rs:58-59` 会 lower，但存的是原样） | `state.rs:58` |
| 通配符只能是 `*.` 前缀 | `*.example.com` 合法，`a.*.com` 非法 | `state.rs:71-78` 只做 `*.` 后缀匹配 |
| **冲突检测** | 与现有站点 `serverNames`、现有 Page `domain` 比较；命中则阻断并指名「已被站点 X / 页面 Y 占用」 | 现状无校验，`store.rs:44` 顺序使**后建者静默接管**（`state.rs:60-90`） |

冲突时给出两个可选动作：「改名继续」/「去看看那个站点」（跳过去）。

**第 2 步：内容来源**

A（反向代理）：

- 上游协议 http/https（`store.rs:130` 只接受这两个）
- 上游主机（必填）、端口 1..65535（必填，`store.rs:135` 校验范围）
- 基础路径（可折叠的高级项，默认空）
- 缓存：开关 + TTL（默认关；高级项）
- 校验：主机非法字符（空格、`http://` 前缀）前端口拦；端口超界给字段级提示

B（静态页面）：

- 目录：下拉列出 `data/files` 一级目录 + 「新建目录」内联输入（调 `POST /api/files`，`api/index.ts:166`）
- 是否 SPA 兜底（`docs/pages.md` 第 3 节）
- 上传 `index.html`：内联 `<input type=file>`（`PUT /api/files/content?name=&path=`，`api/index.ts:169-179`；单文件 ≤ 10 MiB，`FilesView.vue:56-60`）
- 若选根目录（`dir` 空）：显式告警「会把 `data/files` 下所有文件挂出去」
- 校验：目录必须已存在且是普通目录（后端 `admin/pages.rs:28-36` 会 422 `dir_not_found`，前端先跑一遍）
- 该类型默认还需要一个站点吗？**产品决定：默认不建站点**（Page 可 `siteId=null`，`0018` 迁移允许 NULL）。向导完成页明确写「这是一个独立页面，不占用站点位，规则只走全局规则」，并提供「同时登记为一个站点」的 P1 勾选项。

C（整站跳转）：

- 目标地址（必填，`http(s)://` 开头）
- 状态码（默认 302，可选 301/307/308；后端 `status` 字段 `0001_init.sql:49`）
- 明示：需要一条 `redirect` 规则，`matchPath` 留空即匹配该站点全部路径；站点上游不会被用到

**第 3 步：HTTPS**

- 顶部读 `GET /api/system/info` 的 `tlsListen`（`admin/system.rs:52-63`）：
  - 为空 → 黄色阻断提示：「这台机器没有监听 TLS 端口（`rp.toml` 的 `tls_listen` 为空），证书签了也不能用。改完配置重启后再回来。」本步只留「跳过」。
  - 非空 → 提供两个单选：「生成自签证书（内网/调试可用，浏览器会提示不受信任）」/「先跳过，我有正式证书」（后者完成后跳到证书页并预填域名）。
- 勾选自签时字段：域名（自动带入第 1 步第一个 Host，可改）、备用域名（其余 Host 自动带入）、有效天数（默认 90，1..3650，后端 clamp 同范围 `admin/certs.rs:55`）。
- 校验：域名非空、不含协议端口（前端）；天数范围。

**第 4 步：检查**

一份清单，逐条「通过 / 注意 / 不通过」，全部通过才允许「创建」：

| 检查项 | 数据来源 | 不通过时 |
| --- | --- | --- |
| 域名未被占用 | `listSites` + `listPages` | 阻断 |
| 上游地址格式正确（A/C） | 本地校验 + `store.rs:123-139` 同规则 | 阻断 |
| 目录存在且含 `index.html`（B） | `listFiles` | 警告（可继续，完成页提示「未就绪」） |
| 站点会有证书（第 3 步选了签） | 本地状态 | 警告 |
| TLS 监听已开启 | `systemInfo.tlsListen` | 警告 |
| 站点默认启用 | 本地状态 | 提示 |

**第 5 步：完成**

- 结果列表：已创建的对象（站点 #id / 页面 #id / 证书「域名」），失败的步骤带「重试」。
- 下一步四个按钮：打开站点概览 / 看流量 / 看证书 / 试着访问（新窗口打开 `https://host` 或 `http://host`，用第 3 步结果决定协议——不要像 `PagesView.vue:131` 那样写死 http）。
- 提供一段可复制的 `curl -I` 命令（把 Host 填进去），因为「上线验证」需要一个外部视角。

### 5.3 创建后动作与失败处理

顺序（前端串行）：

1. A/C：`POST /api/sites` → 得 `site.id`
2. B：`POST /api/files`（建目录，若用户新建）→ `PUT /api/files/content`（传 index.html）→ `POST /api/pages`（`siteId` = 第 1 步站点或 null）
3. C：`POST /api/rules`（`siteId = site.id`，`action='redirect'`，`matchPath=''`，`target=目标`，`status=状态码`）
4. 第 3 步选了自签：`POST /api/certs/self-signed`
5. 跳转：`/sites/{id}`（B 且无站点则 `/pages`）

失败处理：任何一步失败即停，弹出「已完成 2/3」列表，保留已成功对象的 id 与跳转链接，允许「重试第 3 步」（幂等：页面/证书重试前先查同名是否已存在，避免重复创建）。**不自动回滚**（站点删除会级联删规则，回滚代价高于重试）。

### 5.4 需要后端新增/调整的契约（供架构师确认）

**可选增强 1：原子建站**（P1）

```
POST /api/sites/bootstrap
请求:
{
  "name": "demo",
  "serverNames": ["demo.example.com"],
  "kind": "proxy" | "pages" | "redirect",
  "upstream": { "scheme": "http", "host": "127.0.0.1", "port": 8080, "path": "" },   // kind=proxy 必填
  "page": { "dir": "demo", "spa": false },                                            // kind=pages 可选
  "redirect": { "target": "https://new.example.com", "status": 302 },                // kind=redirect 必填
  "certificate": { "selfSigned": true, "days": 90 },                                 // 可选
  "enabled": true,
  "cache": { "enabled": false, "ttl": 60 }
}
201: { "site": Site, "page": Page|null, "cert": Cert|null, "warnings": [{ "code": "...", "message": "..." }] }
409: { "error": { "code": "host_conflict", "field": "serverNames", "message": "已被站点 demo 占用", "conflict": { "kind": "site", "id": 3 } } }
422: { "error": { "code": "invalid_dir", "field": "page.dir", "message": "目录 `x` 不存在" } }
```

价值：第 4/5 步不再需要「半成品 + 重试」逻辑；Host 冲突有权威判定。若架构师不做，前端按 §5.3 串行实现仍然可用（P0 路径），但冲突校验靠前端拉全量数据比对，存在竞态窗口。

**可选增强 2：就绪度检查**

```
GET /api/sites/{id}/readiness
200: {
  "items": [
    { "key": "host_unique",      "status": "ok"|"warn"|"fail", "message": "..." },
    { "key": "cert_present",     "status": "...", "message": "..." },
    { "key": "tls_listen",       "status": "...", "message": "..." },
    { "key": "page_ready",       "status": "...", "message": "..." },
    { "key": "enabled",          "status": "...", "message": "..." }
  ],
  "sample": { "lastRequestAt": 1735200000, "requests24h": 0, "status5xx": 0 }
}
```

价值：把「上线验证」从「有没有流量」升级为「配置是否自洽 + 最近有没有请求」。**不做也能凑**：`listSites + listCerts + listPages + systemInfo + stats/series` 五个现有接口已经够算（`api/index.ts:130-134` 与 `api/index.ts:184-189` 等），只是页面要多打 5 个请求。

**必须的后端调整（P0，建议本轮做）**：`POST/PUT /api/sites` 在 `validate_site` 里增加「Host 与其他站点 / Page 冲突」校验并回 409，或至少回 warning。现状是后建者静默接管流量（`store.rs:44` + `state.rs:60-90`），产品侧无法只靠前端可靠兜住。

**需要架构师定的问题**：`kind=redirect` 的站点上游字段怎么填（现在 `validate_site` 拒绝空 `upstream_host`）。三个可选：① 放宽校验，`redirect` 站点允许空上游；② 前端填占位值（`127.0.0.1:80`）并在界面说明；③ 不做 C 类型。建议 ①。

---

## 6. 交互逻辑缺陷清单

每条都给现象、期望、级别、以及可追溯的代码位置。

| # | 位置 | 现象 | 期望 | 级别 |
| --- | --- | --- | --- | --- |
| 1 | `views/SitesView.vue:191-222` | 表单无 `:rules`、无 `:model`、无必填标记；名称清空提交才在 toast 里看到后端 400「站点名称不能为空」（`store.rs:124-126`） | 字段级校验，错误显示在对应控件下方，`n-form` 走 `:rules` | P0 |
| 2 | `store.rs:123-139` + `state.rs:60-90` + `store.rs:44` | 同一 Host 可被两个站点声明；快照按 `id DESC`，匹配取第一个 → 后建站点静默接管流量，无任何提示 | 保存前冲突检测；服务端 409（§5.4） | P0 |
| 3 | `views/SitesView.vue:100-108`、`RulesView.vue:251-269`、`CertsView.vue:80-96`、`PagesView.vue:78-94`、`FilesView.vue:85-101`、`ApiKeysView.vue:84-100`、`BansView.vue:60-76` | 确认框的「删除」在异步期间不变灰（`useDialog` 只 await promise 后关闭，naive-ui `es/dialog/src/DialogEnvironment.mjs:62-68`），连点两次会发两次 DELETE，第二次 404 → 弹出「删除失败」但对象其实已删 | 确认按钮 loading + 禁用；失败分支区分「已不存在」 | P0 |
| 4 | `views/SitesView.vue:97` | 删除站点只说「该站点下的规则会一并删除」，漏了级联删的 Pages（`0018_pages_site_scope.sql` 的 `ON DELETE CASCADE`），也没说证书不会删（`admin/certs.rs` 无 site_id） | 影响面按实际条数逐项列出 | P0 |
| 5 | `api/client.ts:44-49` | 401 拦截器直接写 `#/login`，丢掉 `redirect`；守卫的 `?redirect=`（`router/index.ts:47,49`）只覆盖「未登录打开控制台」这一种 | 401 也带 `redirect=<当前 fullPath>`；登录后回原处 | P0 |
| 6 | `views/SettingsView.vue:128-137` + `api/client.ts:13` + `admin/system.rs:214-217` | 改控制台路径热生效，但前端 `consoleBase` 在模块加载时算死一次 | 保存前二次确认；保存后跳新地址；引导用户改书签 | P0 |
| 7 | `layouts/nav.ts:72` + `DefaultLayout.vue:188-190` + `AppTopbar.vue:1-104` | 900px 以下侧栏 `display:none`，底栏只有 5 项 → 文件 / 页面 / API Key 三个入口不可达 | 底栏加「更多」抽屉（§3.3） | P0 |
| 8 | 全仓 grep `role` 只在 `ProfileView.vue:103,143`、`UsersView.vue` | viewer 能看到全部写按钮，点下去吃 403，页面弹「操作失败」 | `canWrite` 控制可见/可用（§4-P0-7） | P0 |
| 9 | `views/PagesView.vue:131` | 「打开」写死 `http://`，配了证书也走明文 | 按 `tlsListen` + 有无证书决定协议 | P1 |
| 10 | `views/PagesView.vue:155-157` + `docs/pages.md` 第 1 节 | `dir` 留空等于绑 `data/files` 根，把全部上传文件一起挂出去，界面无提示 | 留空时显示「会暴露所有文件」的显式告警 | P1 |
| 11 | `docs/pages.md` 第 2 节 + `views/PagesView.vue:53-71` | 同域名既有 Page 又有站点时 Page 优先，站点永远不回源；保存 Page 不提示 | 保存前比对 `listSites`，命中就提示「这个域名会改由页面响应」 | P1 |
| 12 | `views/PagesView.vue:144-146` | 空状态只有文字「先在文件页建目录…」，没有跳转按钮 | 空状态带「上传页面」「去文件」按钮 | P1 |
| 13 | `views/CertsView.vue:143,163` | 两个弹窗写死 `w-460px` / `w-560px`，`base.css:202,263` 的移动端弹窗规则只覆盖 `.form-modal` → 手机上超宽 | 改用 `.form-modal`（桌面 560 / 手机 100vw-16） | P1 |
| 14 | `views/CertsView.vue:34-36`（对照 `SiteDetailView.vue:47-49`） | 站点与证书靠 `serverNames` 字符串比对；通配 Host（`*.a.com`）与具体域名证书互不认账，界面不显示「缺证书」 | 证书与站点建显式关联展示（推导也要标出「通配」二字） | P1 |
| 15 | `views/CertsView.vue:80-96` | 在站点作用域里删证书，可能把别的站点正在用的证书删掉，无提示 | 删除前列出使用它的站点 | P1 |
| 16 | `views/CertsView.vue:122-123` | 「生成自签证书」直接 `showSelfSigned = true`，不复位表单；上次填的域名与天数被带到下一次 | 打开时 reset（或预填当前站点 Host） | P1 |
| 17 | `views/LoginView.vue:48,61` | `n-form` 渲染原生 `<form>` + `@submit.prevent` 与 `@keyup.enter` 双保险，`submit()` 不判 `loading` → 回车可能提交两次，白烧登录尝试配额 | 提交入口单一；`submit` 开头 `if (loading.value) return` | P1（需实测） |
| 18 | `views/ApiKeysView.vue:18,22` 对照 `admin/apikeys.rs:22-24` | 前端权限清单含 `waf`（已退役，提交必 422「未知 scope」），又缺 `users` / `apikeys` 两项（后端支持） | 清单与后端常量对齐；删除 WAF | P1 |
| 19 | `components/traffic/RequestList.vue:46` | 判断「评分≥70」把阈值写死 70；而阈值是运行时可配的（`SettingsView.vue:41-47` 的 `botScoreClient` 等），改了设置这里不跟 | 阈值从设置读；或只显示分数不判断 | P1 |
| 20 | `views/SiteDetailView.vue:70-71` | `onMounted(load)` + `watch(siteId, load)` 无请求序号/取消，快速切换站点时旧响应可能覆盖新响应（`load` 里有 3 次串行 await） | 加 `requestId` 或 `AbortController`；丢弃过期响应 | P1 |
| 21 | `views/SiteDetailView.vue:58-64,50` | 切时间范围走 `loadSeries`，与 `load` 的 `statsSeries` 并行时可能落到同一个 `series`，且都无竞态保护 | 同上 | P1 |
| 22 | `views/RulesView.vue:390`、`views/CertsView.vue:111` | 两页都没有 `watch(scopeId, load)`，而 `TrafficView.vue:251` 与 `SiteDetailView.vue:71` 有 → 浏览器前进/后退在不同站点的同名路由间切换时，数据可能是上一个站点的 | 四处统一加 `watch`（或统一 `key` 强制重挂） | P1 |
| 23 | `stores/theme.ts:29` | `systemDark` 在 store 创建时读一次，`auto` 模式下系统切换深色不跟随（无 `matchMedia` 监听） | 监听 `change` 事件 | P2 |
| 24 | `stores/auth.ts:17-31` + `router/index.ts:45-49` | `fetchMe()` 把 `ready` 无条件置 true（`finally`）；网络抖动导致探测失败后，`ready=true` 且 `username` 为空，后续导航不再重试 → 有会话也被钉在登录页 | 区分「未登录」与「请求失败」，失败不置 ready | P2 |
| 25 | `router/index.ts:42-51` | 并发导航时两个守卫都会 `await fetchMe()`（无 in-flight 去重），发两轮探测 + `/me` | 复用一个 pending promise | P2 |
| 26 | `views/BansView.vue:78-85` | 「封禁查询」输入为空时 `check()` 静默 return，无任何反馈（对比 `addBan` 有提示） | 给「先填一个 IP」 | P2 |
| 27 | `views/FilesView.vue:52-70` | 上传大文件（≤10 MiB）期间只有 toast，无进度、无禁用；重复点击可选择两次 | 上传中禁用入口 + 进度 | P2 |
| 28 | `views/TrafficView.vue:36` | `drawerWidth` 只读一次 `window.innerWidth`，窗口缩放后不跟 | 响应式 | P2 |
| 29 | `views/SettingsView.vue:103-113` 对照 `ProfileView.vue:72-84` | 同一个「改口令」写了两遍，成功文案还不一样（「口令已更新」vs「口令已更新，其它设备的会话已失效」） | 收敛到个人资料，一句准话 | P2 |
| 30 | `layouts/AppSidebar.vue:61-62,242-248` | 侧栏底部「数据面运行中」+ 绿点纯静态，服务挂了也照常绿 | 由 `/health` 驱动；拿不到就不显示 | P2 |
| 31 | `components/ResponsiveTable.vue:29-34` | 每次渲染都 `defineComponent` 造新组件，单元格随重渲染重建；桌面端无空状态插槽，手机端写死「暂无数据」 | 用渲染函数直接返回 vnode；接 `#empty` | P2 |
| 32 | `views/LoginView.vue:26` | `String(route.query.redirect \|\| '/dashboard')`：`redirect` 若是数组（重复参数）会拼成 `a,b` 跳到兜底 | 取第一个值并校验以 `/` 开头 | P2 |
| 33 | `views/ProfileView.vue:96` | 「返回概览」用 `router.push('/')`，依赖 `/`→`/dashboard` 的跳转；返回语义应走 history 或直达 dashboard | `router.push({name:'dashboard'})` | P2 |

---

## 7. UI 文案去 AI 味规范

基于 humanizer 的判据（套话拔高、宣传词、机械三段并列、破折号堆叠、空泛承诺、翻译腔、以 -ing 结尾的假深度），结合本产品「本地自托管、用户就是管理员」的语境。

### 7.1 基调

**说人话的技术说明，不哄人、不吓人、不推销。** 用户在这台机器上有 root 权限，最关心的是「发生了什么」和「我该改哪里」。判断标准一句话：把每句文案读给一个刚装好 nginx 的人听，他能照做。

三条硬规则：

1. **不承诺未来**。界面里不出现「下一版」「即将支持」「敬请期待」。
2. **不宣布状态，除非数据支持**。静态绿点「运行中」属于假状态（`AppSidebar.vue:61-62`）。
3. **说后果，不说形容词**。「已保存，下一次请求生效」比「保存成功，配置已生效，尽享丝滑」有用。

### 7.2 称谓与术语表（固定，不再换说法）

| 用 | 不用 |
| --- | --- |
| 站点 | 项目、应用、实例、站点配置项 |
| Host / 域名（同一处只用一种，Host 指「一组主机名」，域名指单个） | 域名地址、访问域名、主机头 |
| 上游 | 源站、后端、后端服务、后端地址 |
| 页面（首现可写「页面（Pages）」） | Page、页面文件、静态站点项目 |
| 证书 / 自签证书 | SSL 证书（除非在解释 HTTPS 时）、证书文件 |
| 规则 / 动作 / 条件 / 改写步骤 | 策略、条目、判定项 |
| 应急防护（Under Attack） | 攻击模式、防护模式、Under Attack（裸英文，除首次括注） |
| 本机 / 这台机器 | 本地环境、宿主机 |

### 7.3 动词表

用：新建、添加、保存、启用、停用、打开、复制、解绑、删除、解封、吊销、重试、检查。
不用：一键、快速上手、轻松搞定、赋能、智能、极致、无缝、全新升级、强大、掌控、护航。

### 7.4 错误提示写法

公式：**发生了什么 + 改哪一格 + 改成什么**。主语是被操作的字段或对象，不用「系统」「操作」当主语。

| 反例 | 正例 |
| --- | --- |
| 操作失败 | 端口要在 1 到 65535 之间 |
| 保存失败 | 上游主机填了 `http://127.0.0.1`，这里只写主机名（`127.0.0.1` 或 `example.com`） |
| 请检查您的输入是否正确 | 天数要在 1 到 3650 之间 |
| 数据异常，请稍后重试 | 这台机器连不上数据库（连接超时），检查 `data/routerplus.db` 是否可写 |
| 该操作存在风险，确认继续？ | 删除站点「demo」。它的 3 条规则、1 个页面会一起删掉，证书保留。 |

不要感叹号，不要「抱歉」「请放心」，不要用「系统」当主语。

### 7.5 现状 → 改写 对照表（16 条）

| # | 位置 | 现状 | 改写 |
| --- | --- | --- | --- |
| 1 | `views/LoginView.vue:44` | 自托管流量控制台 | 本地部署的建站控制台 |
| 2 | `layouts/AppSidebar.vue:62` | 数据面运行中 | 运行中（状态由 `/_console/health` 驱动，探不到就不显示这一行） |
| 3 | `layouts/DefaultLayout.vue:123` | Under Attack 已开启 · 挑战模式 | 应急防护已开启 · 访客要先通过校验 |
| 4 | `views/SitesView.vue:164` | 规则 / WAF | 打开站点（跳的是概览，`router/index.ts:18-20`；规则入口另开一个次级按钮） |
| 5 | `views/SitesView.vue:182` | 全局规则 / WAF | 全局配置 |
| 6 | `views/SitesView.vue:179` | 按 Host 把请求转发到上游 | 一个站点就是一个域名：把它的请求交给上游，或交给这台机器上的文件 |
| 7 | `views/SitesView.vue:97` | 确认删除「demo」？该站点下的规则会一并删除。 | 删除站点「demo」？它的 3 条规则、1 个页面会一起删掉，证书保留。 |
| 8 | `views/PagesView.vue:105` | 把 data/files 下的一个目录挂到域名上：只服务 GET / HEAD，不列目录；规则与封禁先生效 | 用这台机器上的文件夹做网站。只响应 GET 和 HEAD，不列目录；封禁和规则先判断。 |
| 9 | `views/PagesView.vue:145` | 还没有 Page。先在「文件」页建目录并上传 index.html，再回来绑定域名。 | 还没有页面。上传一个 index.html，再把它绑到域名上。（下方给「上传页面」按钮） |
| 10 | `views/CertsView.vue:119` | TLS 终止用证书，按 SNI 匹配域名；保存后热加载，无需重启 | HTTPS 用的证书，按域名自动匹配；保存后立刻生效，不用重启 |
| 11 | `views/DashboardView.vue:78` | 最近 24 小时的请求、拦截与进程负载，每 5 秒刷新 | 最近 24 小时的请求与拦截，每 5 秒刷新 |
| 12 | `views/DashboardView.vue:55` | 数据库忙等（单位「次」） | 数据库等待（放进「这台机器的负载」，附一句「连接池拿不到连接时会累加」） |
| 13 | `views/TrafficView.vue:419` | 按优先级逐条评估；跳过原因：site / method / path / condition | 按顺序逐条试；没跑的原因：站点不匹配、方法不匹配、路径不匹配、条件不满足 |
| 14 | `views/TrafficView.vue:397` | 请求体暂未采集（GET 无体；POST 体在下一版按 tap 采集） | 这条请求没有保存请求体。只有开了「证据采集」且响应体在上限内时才会存。 |
| 15 | `views/TrafficView.vue:350` | 缓存栏显示 `hit` / `miss` / `bypass` 原值 | 命中缓存 / 未命中 / 不走缓存 / 缓存过期；空值显示「不走缓存」 |
| 16 | `components/traffic/RequestList.vue:47-48` | HIT / MISS | 命中 / 未命中 |

补充同类项（同样要改，写法与上表一致）：`TrafficView.vue:344`「WebSocket / Upgrade」→「WebSocket 长连接」；`views/ApiKeysView.vue:119` 直接显示 `sites:write` →「站点 · 写」；`views/BansView.vue:110`「按单个 IP 或 CIDR 封禁；环回地址永远放行」→「按 IP 或网段封禁；本机地址永远不封」；`views/BansView.vue:23`「status403（返回 403）」→「直接返回 403」，`drop（直接断开）`→「掐断连接」；`views/SettingsView.vue:152,235,292,327` 四个「保存 X 设置」→ 区块内统一「保存」，区块标题承载语义；`views/ProfileView.vue:108`「服务端会话（令牌只存哈希）；改口令会吊销其它设备」→「登录状态存在服务端，改口令后其它设备要重新登录」。

### 7.6 保留的技术精度（这些「啰嗦」是对的，不要简化掉）

`RulesView.vue:398`「方法 + 路径前缀命中后执行动作；更长前缀优先，同长度按优先级升序」、`SettingsView.vue:322`「每行一条：ip:10.0.0.0/8 或 path:/assets」、`PagesView.vue:121` 的 title「目录不存在或没有 index.html」——这类句子直接给判据，属于必要精度。改文案时不得把它们压成「支持按条件匹配」。

---

## 8. 待确认 / 风险与验收标准

### 8.1 需要架构师确认的问题

| # | 问题 | 影响 | 建议 |
| --- | --- | --- | --- |
| 1 | `POST/PUT /api/sites` 是否加 Host 冲突校验（409） | 不加则 §4-P0-2 的冲突标签只能靠前端全量比对，有竞态 | 加，见 §5.4 |
| 2 | `kind=redirect` 站点的上游字段能否留空 | 决定向导第 2 步 C 分支是否成立 | 放宽校验；否则 C 类型只在界面写「占位」 |
| 3 | 是否新增 `POST /api/sites/bootstrap` 与 `GET /api/sites/{id}/readiness` | 决定向导是「原子创建」还是「串行 + 重试」 | 至少做 readiness；bootstrap 可选 |
| 4 | 是否把 `tls_listen` 纳入可热改设置 | 决定「一键 HTTPS」能不能做出来 | 不建议（要重开监听端口，风险高于收益）；向导里明示配置方法 |
| 5 | 站点列表排序（`store.rs:44` 的 `id DESC`）是否改 | 冲突时的接管顺序由它决定 | 与 ① 一起处理即可，不必单改 |
| 6 | `PagesView` 复用为站点作用域页面时，`siteId` 过滤在服务端还是前端 | 影响 §4-P0-4 的实现量 | 现有 `GET /api/pages` 全量返回，前端过滤即可（≤ 几十条） |
| 7 | 移动端底栏「更多」抽屉是否与侧栏共用一份 `nav.ts` 数据 | 决定要不要重构 nav 结构 | 共用，`nav.ts` 已是唯一定义处（`nav.ts:17`） |

### 8.2 风险

1. **`siteId=0` 的语义绑得很深**。它同时是「全局规则/全局证书」的作用域（`rules.rs` 的 `site_id IS NULL`、`CertsView.vue:33`）和「需要 site-settings 才显示」的判定（`nav.ts:62`）。把设置页独立出去后，要保证 `siteGroups(0)` 与 `/sites/0/*` 仍指向同一份数据，否则会出现「两个全局规则页」。风险等级：中。缓解：路由不动，只改入口与标签。
2. **改文案会撞测试**。前端 8 个 spec（`views/__tests__/` 7 个 + `components/traffic/__tests__/request-list.spec.ts`）里有断言依赖当前文案，`pages.spec.ts`、`bans.spec.ts`、`rules-scope.spec.ts` 尤其可能命中。缓解：改文案与改测试同 PR，`pnpm test` 必须全绿。
3. **e2e 语义依赖管理面前缀**。所有 e2e 走 `/_console/api/...`（交接 §6），本轮只动前端，但若顺手改了控制台路径默认值，192 处调用会全挂。缓解：本轮不碰 `consolePath` 默认值。
4. **`.vue` 里不允许写色值**（`styles/base.css:4-7`）。UI 升级新增组件必须用 `tokens.css` 的变量；现存的 1 处 `!important`（`SettingsView.vue:361`）是反例，正好在这次清掉。
5. **「上线验证」的口径陷阱**。没有健康检查接口，只能看「最近 5 分钟有没有该 Host 的请求」；「0 请求」不等于「不通」（可能只是没人访问）。界面必须写成「最近没有访问记录」，不能写成「站点未通过检测」。
6. **压测/漏洞修复可能改动数据面错误码**（如 431/408 语义），流量页的状态码着色依赖 `format.ts:30-36` 的分档，需在两条线合并时对一次。
7. **时区/时间展示**：`formatTime` 用本地时间（`utils/format.ts:11-16`），站点列表新增「最近请求时间」列要沿用同一实现，避免两处时间基准不同。

### 8.3 产品级验收清单（可测）

**A. 建站闭环（人工走一遍，5 分钟计时）**

- [ ] 空库启动 → 登录 → 首屏看到空状态 → 点「新建站点」→ 向导 5 步 → 完成页出现「打开站点」→ 站点概览显示该站信息 → 5 分钟内完成，全程不看文档。
- [ ] 向导里故意把 Host 填成已存在站点的 Host：第 4 步检查清单显示「不通过」，理由指名占用者，无法提交。
- [ ] `tls_listen` 为空时，第 3 步显示阻断提示；`tls_listen` 非空时，选「生成自签证书」后 30 秒内完成，站点概览显示「已有证书」。
- [ ] 选「静态页面」：完成页提示这是独立页面；给一个目录已存在但缺 `index.html` 的路径，出现「未就绪」且能被识别。

**B. 导航与可达性**

- [ ] 桌面：一级入口 9 个（站点/页面/概览/流量/封禁/文件/设置/账号/API Key），分组为 站点 / 流量 / 平台。
- [ ] 站点作用域 6 项（概览/页面/规则/证书/流量/站点设置）；`/sites/0/*` 只在站点列表的「全局配置」按钮进入。
- [ ] 375×667：9 个全局入口 + 6 个站点入口全部 ≤ 2 次点击可达。
- [ ] 不存在任何地方还写着 WAF（`grep -ri waf frontend/src --include=*.vue` 为空）。

**C. 交互缺陷**

- [ ] §6 编号 1~8（P0）全部复现失败；编号 9~22（P1）至少复现失败；逐条给结论。
- [ ] 连点删除确认两次，Network 只有一条 DELETE，且无「删除失败」toast。
- [ ] 会话过期后点任一页面，跳登录带 `redirect`，登录后回到原页。
- [ ] 改控制台路径后，页面给「跳转到新地址」，不出现一整屏 404。
- [ ] viewer 账号：Network 里除 GET 外 0 请求。
- [ ] 快速连续切换两个站点（概览页 5 次/秒），最终显示的数据属于最后选中的站点。

**D. 文案**

- [ ] §7.5 的 16 条逐条对照改完，`grep` 不再命中 `HIT`、`MISS`、`bypass`、`Upgrade`、`site / method / path / condition`。
- [ ] 界面不出现「下一版」「敬请期待」「一键」「智能」「赋能」「无缝」「极致」。
- [ ] 每条错误提示都能回答「改哪一格」：随机抽 5 条错误分支验证。
- [ ] 桌面与手机空状态文案逐字相同（对 9 个列表页截图比对）。

**E. 压测与漏洞（产品侧验收口径，执行归架构师/QA）**

- [ ] 有压测报告，且报告里给出三类数字：① 单站点反向代理的 RPS 与 P99 延迟拐点；② 规则数量增长（0/10/100/500 条）对延迟的影响曲线；③ 缓存命中率对 RPS 的影响。
- [ ] 有漏洞检测报告，覆盖至少：Host 头注入（含重复 Host）、路径穿越（`..`/编码变体）、响应头注入（改写步骤）、Pages 目录穿越、超大请求体 / 慢速连接、`/api/*` 越权（对外端口根路径必须拿不到管理面，交接 §6 的硬约束）、XSS（证据层响应体回显到控制台）。
- [ ] 每个发现项都有：复现步骤、影响面、是否已修、若未修是否写进 waiver。**没有「虚假通过」**（`capabilities.yaml` 要求 implemented 必须有证据）。
- [ ] 压测/修复后，本轮 UI 改动涉及的接口契约不变；若有变更，`cargo xtask openapi gen` + `pnpm gen:api` 同步，`pnpm build` 通过。
- [ ] 六道门禁 `cargo xtask check` 6/6；`cargo test`、`pnpm test` 全绿。

---

## 附：本轮读取的关键文件

- 前端：`frontend/src/layouts/{nav.ts,DefaultLayout.vue,AppSidebar.vue,AppTopbar.vue,AppDock.vue}`、`router/index.ts`、`stores/{auth,theme,security}.ts`、`api/{client.ts,index.ts}`、`components/ResponsiveTable.vue`、`components/traffic/*`、`views/*.vue`（14 个）、`styles/{tokens.css,base.css}`、`utils/format.ts`
- 后端：`backend/src/{config.rs,state.rs,store.rs,proxy.rs,admin/sites.rs,admin/certs.rs,admin/pages.rs,admin/apikeys.rs,admin/system.rs}`、`migrations/{0001_init.sql,0013_pages.sql,0018_pages_site_scope.sql}`
- 文档与契约：`docs/handoff.md`、`docs/pages.md`、`capabilities.yaml`、`schema/rp.model.yaml`、`version.json`

未核实项（需在实现前确认）：
- `LoginView` 的回车双提交（`LoginView.vue:48,61`）是否真的产生两次 POST — 需实际按回车看 Network。
- Naive UI `useDialog` 的确认按钮在 loading 期间是否可重复点击 — 代码只 await 后关闭，实测可能因遮罩挡点。
