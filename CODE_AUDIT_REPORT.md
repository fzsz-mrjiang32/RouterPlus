# 代码抽查报告（第8条）

抽查时间：本轮改动完成后 · 范围：`packages/server/src`、`packages/web/src`、相关单测

## 一、验证结果

| 项目 | 结果 |
| --- | --- |
| `pnpm build`（web + server） | 通过 |
| `pnpm test` | 96 个测试文件 / 1097 通过 / 1 跳过 |
| `pnpm --filter web lint`（vue-tsc） | 通过 |
| `pnpm --filter server lint` | 0 error / 6 warning（均为改动前既有，非本轮引入） |

## 二、抽查中发现并已修复的问题

1. **boeyu 插件删除后文案仍引用不存在的插件**：`i18n` 的 `ipbanHint` 与 IP 身份提示仍写「需先启用 security.ipban 插件」，但该插件已随第4条移除。已改为「IP 封禁是主干内置能力，无需插件」。
2. **内置文档与实现不一致**：`docs-content.ts` 仍列出 6 个「内嵌插件」，与「插件清单只剩 boeyu」矛盾。已改为「唯一模块 boeyu + 4 类核心能力已写进内核」。
3. **插件 store 注释过时**：`stores/plugins.ts` 仍描述「关闭模块就隐藏入口」的旧门控语义。已更新为「入口常驻，boeyuEnabled 仅兼容保留」。
4. **命令面板残留 boeyuEnabled 监听**：`CommandPalette.vue` 里监听开关清空搜索结果的逻辑已移除（搜索结果改由后端按启用状态过滤）。

## 三、仍需你关注的问题 / 限制

| # | 问题 | 说明与建议 |
| --- | --- | --- |
| 1 | **"自动识别不自动"的根因未在代码层改动** | 服务端 `device-lookup.service.ts` 的 `lookupAuto()` 是落库时自动触发的（16 位 hex → 真人），且不受 `deviceLookupEnabled` 开关影响，除非设置了环境变量 `AUTO_DEVICE_LOOKUP_DISABLED=1`。若你看到"待识别"长期不消失，请先确认该环境变量未设置、且反查端点可达（默认回退 `DEFAULT_YGK_LOOKUP_URL`）。本轮只补全了展示字段，未改反查逻辑。 |
| 2 | **drop「不响应」会占用连接最多 30 秒** | 第6条的 blackhole 让连接挂起、不发任何字节，服务端用 30s 兜底定时器释放 fd。高强度攻击下这比直接 destroy 更耗资源——这是「真不响应」语义的固有代价。若需要更短/可配置，可把 `DROP_HANG_MS` 提为配置项。 |
| 3 | **路径展示改为完整 URL，但规则匹配仍用裸路径** | 第3条把流量列表/详情/预填的名称展示改成 `[ http://host/path ]? query`；但 `matchPath` 预填仍是裸路径——规则引擎按 `normalizePath` 匹配，填完整 URL 会导致规则失配。若你确实要「按域名维度匹配」，需要改规则引擎的匹配口径（较大改动，未做）。 |
| 4 | **插件快照保留 builtin/external 字段** | 为兼容前端类型与旧测试，`snapshot()` 仍返回 `builtin=0 / external=1`，并新增 `capabilities`。字段语义与注释略有出入，但行为正确。 |
| 5 | **服务端的 999 落库约定未改** | 999 是内部约定码（统计、反爬评分依赖它），仅前端展示为「拒绝访问」。若连数据库里的值也想改，需要同步改 traffic.service / crawler.service / block-reason 等一整条链，风险高，未做。 |
| 6 | **lint 6 个既有 warning** | `admin-session.service.ts`、`ip-identity.resolver.ts`、`raw-access.guard.ts`、`worker.service.ts` 及两个 test 文件存在未使用变量告警，均为改动前就存在的问题，与本轮无关。 |

## 抽查结论
- 本轮 8 条改动均通过构建与全部 1097 项测试，类型检查无错。
- 抽查中发现并修复了 4 处文档/文案与新架构的残留不一致（见第二节）。
- 上表 6 项为非阻塞性问题，其中 #1（自动识别）与 #3（路径匹配口径）需要你确认是否要进一步深入改。
