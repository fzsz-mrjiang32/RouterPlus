# 设计稿：CDN 缓存

> 状态：**一期已实现（v2.0.0-a14）**；**二期部分落地（v2.0.0-b2）**：Vary 策略（accept-language）与 stale-while-revalidate 宽限期已实现；**Rust 五进程数据面已实现同一套缓存语义**（见文末「实现说明（Rust 数据面）」）。增量统计持久化、条件缓存仍未做。以下为设计原文，实现差异见文末「实现说明」。

## 现状

`packages/server/src/proxy/response-cache.ts` 已实现站点级缓存，接入点在 `proxy.middleware.ts`：

- 仅缓存匿名 GET + 200 + 无 `set-cookie` + 非流式 content-type + body ≤ 512KB；
- 带 `Authorization` / `Cookie`、响应带 `Vary`、请求 `no-store`/`no-cache` 一律绕过（防跨用户串号）；
- 固定 `MAX_CACHE_ENTRIES=200`、`MAX_CACHE_BODY_BYTES=512KB`，进程内存 LRU；
- 缓存键 `buildCacheKey(siteId, method, url)` = 站点 id + 方法 + 完整 URL；
- 命中回 `x-cache: HIT`，写入 TTL 取 `site.cacheTtl`（默认 60s）。

这些是 CDN 的地基，但还缺：按路径的缓存规则、缓存命中统计、手动清除、过期策略的精细化、容量可配。

## 目标

把站点级"开/关 + 全局 TTL"升级为**可编排的 CDN**：

- 按站点 / 路径前缀配置缓存策略（TTL、缓存键组成、是否忽略查询参数）；
- 命中 / 未命中 / 淘汰的可观测统计（站点、路径维度）；
- 手动清除（按 URL / 按站点 / 全量）；
- 容量与上限可配。

## 缓存键设计

在现有 `siteId + method + url` 基础上引入策略化键：

```
key = siteId | method | path | <query 策略> | <vary 策略>
```

- `query` 策略：`all`（完整查询）/ `ignore`（忽略所有查询）/ `allowlist`（只保留指定参数，如 `page,size`）。
- `vary` 策略：默认严格遵守响应 `Vary`（有 Vary 不缓存）；可选 `varyAcceptLanguage`（把 `accept-language` 纳入键，其余仍绕过）。
- 安全底线不变：任何带凭证的请求一律绕过，不因策略配置而放宽。

## 缓存规则（新数据模型）

```prisma
model CacheRule {
  id          String @id @default(cuid())
  siteId      String?            // null = 全局规则
  pathPrefix  String @default("/")
  enabled     Boolean @default(true)
  ttlSeconds  Int @default(60)
  queryMode   String @default("all")   // all | ignore | allowlist
  queryAllow  String @default("")      // allowlist 时的参数名，逗号分隔
  priority    Int @default(0)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}
```

匹配：同一请求可能命中多条规则，取 `priority` 最大者；未命中任何规则时回退站点级 `cacheEnabled/cacheTtl`（保持向后兼容）。

## 命中统计

在 `CacheEntry` 上补计数，并暴露聚合：

- 每条：`hitCount`、`createdAt`、`lastHitAt`、`sizeBytes`；
- 全局：`hits` / `misses` / `evictions` / `currentEntries` / `currentBytes`；
- GraphQL 新增 `cdnStats(siteId?, range)` 与 `cacheEntries(siteId?, limit)`（供管理页查看当前缓存内容）。
- 统计只进内存与 GraphQL 查询，不落库（避免给 SQLite 写放大，沿用现有"统计不打满库"的原则）。

## 管理 API 与 UI

- GraphQL：`cacheRules` / `saveCacheRule` / `deleteCacheRule` / `purgeCache(input: { siteId?, url? })` / `cdnStats`。
- UI：设置新增"CDN 缓存"分类 —— 规则列表（站点/路径前缀/TTL/查询策略/优先级/启停）、命中统计卡片、缓存条目预览、清除按钮（URL/站点/全量三档，全量需二次确认）。
- 站点页（GatewayView）保留原有 `cacheEnabled/cacheTtl` 开关，标注"全局默认值，可被 CDN 规则覆盖"。

## 容量与淘汰

- `MAX_CACHE_ENTRIES` / `MAX_CACHE_BODY_BYTES` 提升为可配（`CDN_MAX_ENTRIES` / `CDN_MAX_BODY_BYTES` 环境变量，设默认值），仍用 LRU。
- 淘汰时累加 `evictions`；单条 body 超限不缓存（不变）。

## 与引擎 / 集群的关系

- CDN 是数据面能力：NestJS 数据面完整支持；Rust 预览数据面暂无缓存实现，命中开启缓存的站点时回退 NestJS（复用 `computeDataPlaneBlockers()` 的回退机制，新增 `cache` 能力位）。
- 集群：缓存是**节点本地**的，不跨节点共享。master 下发 CDN 规则，各 slave 各自缓存。不做分布式缓存（避免引入 Redis，违背"单文件无外部依赖"定位）。

## 分期与验证点

1. 一期：缓存规则 CRUD + 策略化键 + 命中统计 + 手动清除 + UI。
2. 二期：增量统计持久化、条件缓存（按响应头细粒度）、 stale-while-revalidate。

**关键验证**：安全底线（凭证请求永不缓存）必须有回归测试覆盖；缓存键策略改变不能导致跨用户串号；`Vary` 处理不能因配置放宽而退化。

---

## 实现说明（v2.0.0-a14 一期）

- **数据模型**：`CacheRule`（迁移 `20261227000000_cdn_cache_rules`）+ `CdnService` 管理 CRUD，规则在进程内缓存，变更时失效，热路径不查库。
- **策略化键**：`src/proxy/cache-key.ts` 实现 all / ignore / allowlist 三种查询策略（纯函数，单测覆盖）；allowlist 参数排序避免顺序差异产生多份缓存。
- **命中统计**：`ResponseCache` 增加 hits/misses/evictions/currentEntries/currentBytes 与每条目 hitCount/lastHitAt；`cdnStats` / `cacheEntries` GraphQL 查询，只进内存不落库。
- **手动清除**：`purgeCache(input)` 支持按 URL 子串 / 站点前缀 / 全量三档；UI 全量清除二次确认。
- **容量可配**：`CDN_MAX_ENTRIES` / `CDN_MAX_BODY_BYTES` 环境变量，缺省沿用 200 / 512KB。
- **安全底线**：缓存资格判断（凭证/no-store/Vary/set-cookie 绕过）完全保留，CDN 规则只覆盖键策略与 TTL，**不放宽任何缓存条件**；有专门回归测试覆盖。
- **兼容与降级**：`CdnService` 是可选依赖，测试夹具未注册时回退原站点级 `ResponseCache`；未命中任何规则时 TTL/键回退站点级默认。
- **与集群/引擎**：缓存为节点本地内存，不跨节点共享（一期未做分布式缓存）；Rust 预览数据面缓存回退位（`computeDataPlaneBlockers` 的 `cache` 位）尚未加入，命中缓存站点仍走 NestJS 数据面——留待二期。

---

## 实现说明（v2.0.0-b2 二期）

### 1. Vary 策略：`varyMode`（`CacheRule.varyMode`）

一期遇到响应带 `Vary` 就整条不缓存（最安全，但 `Vary: accept-language` 的多语言站点命中率为 0）。二期加一档：

| varyMode | 行为 |
|---|---|
| `strict`（默认） | 任何 `Vary` 都不缓存——与一期完全一致 |
| `accept-language` | 仅当 `Vary` **恰好只有** `accept-language` 时允许缓存，并把主语言标签（`zh-CN,zh;q=0.9` → `zh-cn`）纳入缓存键 |

- 判定用 `varyIsAcceptLanguageOnly()`：出现第二个变体维度（`accept-encoding`、`*` 等）一律不放宽——键里只带了语言，其余维度被忽略就会串号。
- 键形如 `siteId|GET|/path|lang=zh-cn`；`normalizeAcceptLanguage` 只取主标签，避免 `q=` 权重差异产生多份缓存。
- **安全底线不变**：凭证 / `no-store` 的拦截发生在 `isCacheable` 的 Vary 判断之后，放宽 Vary 不会放宽它们（有回归测试）。

### 2. stale-while-revalidate：`staleSeconds`（`CacheRule.staleSeconds`）

`CacheEntry` 新增 `staleUntil`；`set(entry, ttl, staleSeconds)` 时算出宽限期。

**语义是「过期后最多回一次 stale」而不是后台抓取**：

- 过期但仍在 `staleUntil` 内 → `get()` 返回 `stale: true` 的条目，响应头 `x-cache: STALE`，**同时把该条目从缓存删掉**；
- 于是**下一个**请求必然 miss → 回源 → 写入新内容。

为什么不写后台抓取：后台抓取要绕过改写/WAF/规则链路直接打上游，风险大于收益（可能把本应被规则拦下的内容写进缓存）。用「删条目让下一个请求回源」把回源压力从「刚好撞上过期的那一个请求」挪开，代价是宽限期内最多只有一次 stale，不会出现无限期返回旧内容。

`stats()` 新增 `staleHits` 单独计数，不污染 `hits`。

### 3. 仍未实现（保持二期边界）

- **增量统计持久化**：统计仍只进内存（沿用「统计不打满库」的原则），重启即清零。
- **条件缓存（按响应头细粒度）**：目前只支持 Vary 维度，没有 `Cache-Control` / `ETag` 语义。
- **Rust 预览数据面 `cache` 回退位**：命中缓存站点仍走 NestJS 数据面，`computeDataPlaneBlockers()` 未新增 `cache` 能力位。
- **分布式缓存**：设计稿已明确不做（不引入 Redis）。

---

## 实现说明（Rust 数据面）

`rust/crates/rp-engine/src/cache.rs` + `proxy.rs` 把同一套 CDN 缓存语义落到五进程架构的 `rp-engine` 进程内，面板 GraphQL 与旧 NestJS 保持同一契约（`cacheRules` / `saveCacheRule` / `deleteCacheRule` / `cdnStats` / `cacheEntries` / `purgeCache`）。

### 1. 缓存资格与安全底线（与 TS 版逐条对齐）

- 只有**站点 `cacheEnabled=true`** 才进入缓存流程；命中 `cache_rule` 只覆盖键策略、TTL、Vary 模式与宽限期，**不放宽任何资格判断**。
- 请求侧：仅 `GET`；带 `Authorization` / `Cookie` / `Proxy-Authorization` 或 `Cache-Control: no-store/no-cache`、`Pragma: no-cache` 一律绕过（既不读也不写）。
- 响应侧：仅 `200`；带 `Set-Cookie`、`content-type` 含 `event-stream`/`octet-stream`/`stream`、带不可放宽的 `Vary` 一律不缓存；body 为空或超过 `cacheMaxBodyBytes` 不缓存。

### 2. 缓存键与规则

- 无规则：`siteId|METHOD|path[?query]`；命中规则：`siteId|METHOD|policyPath[|lang=xx]`。
- 规则匹配：`enabled`、`siteId` 为空（全局）或等于当前站点、`pathPrefix` 前缀匹配，取 `priority` 最大者（同优先级按 `createdAt` 早者优先）。
- `queryMode`：`all` / `ignore` / `allowlist`（只保留指定参数，按原始 `name=value` 排序；参数名支持 URL 解码）。
- `varyMode`：`strict`（默认，任何 `Vary` 不缓存）/ `accept-language`（仅当 `Vary` 恰好只有 `accept-language` 时缓存，并把主语言标签纳入键，其余维度仍不缓存）。
- 规则变更经 sqlite 广播 `config.changed`（`kind=cacheRule`），引擎热加载 `cache_rule` 表，不重启进程；已存在的旧键条目按各自 TTL 自然过期或手动清除。

### 3. 写入、SWR 与容量

- 回源响应在**流式回传给客户端的同时**收集副本（不额外缓冲整条响应再发送）：带 `content-length` 的响应收满即写回；未知长度在流结束时写回；超限/出错/超时直接丢弃，不改变流式语义。
- `staleSeconds > 0` 时，过期但在宽限期内的请求返回 `x-cache: STALE` 与旧内容，并**删除该条目**——下一次请求必然回源，不引入绕过规则/WAF 的后台抓取。
- 容量有界：`engine.cache_max_entries`（默认 200）+ `engine.cache_max_body_bytes`（默认 512KB，可用 `RP_CACHE_MAX_ENTRIES` / `RP_CACHE_MAX_BODY_BYTES` 覆盖）；超条目上限按 LRU 淘汰并累加 `evictions`。
- 统计只进内存：`hits` / `misses` / `evictions` / `currentEntries` / `currentBytes` / `staleHits`，条目含 `hitCount` / `lastHitAt` / `storedAt` / `expiresAt`。

### 4. 接口与可观测

- 引擎管理面（仅本机）：`GET /cache/stats`、`GET /cache/entries?limit=`、`POST /cache/purge`（`url` 子串 / `siteId` 前缀 / 都不传 = 全量，返回 `removed`）；`/status` 的 `cache` 段与 `/metrics` 的 `cacheHits` / `cacheStaleHits` / `cacheMisses` 同步暴露。
- 面板 GraphQL：`cdnStats` / `cacheEntries` 直读引擎管理面；`purgeCache` 调引擎清除并返回条数；`saveCacheRule` 解包 `input` 后落库并返回最新规则列表；`deleteCacheRule` 返回删除后的规则列表。
- 规则落库前归一化：缺省 `enabled=true`、`pathPrefix=/`、`ttlSeconds` 钳制 `1..86400`、`staleSeconds` 钳制 `0..3600`、`queryMode` / `varyMode` 非法值回退默认。

### 5. 验证与边界

- `cargo test -p rp-engine --lib cache`：8 项单测（规则优先级与作用域、三种查询策略、Vary 语言键、凭证/no-store、响应资格、LRU/过期/stale/容量、三种清除）。
- `cargo test -p rp-engine --test cache_proxy`：2 项端到端（命中/绕过/POST/Set-Cookie/站点开关/管理端点；Vary 分语言键、strict 不缓存、allowlist 键、SWR 只回一次）。
- `rust/scripts/e2e.sh` 新增 CDN 步骤：站点开启缓存后首次回源、第二次 `x-cache: HIT`、带凭证绕过、GraphQL `cdnStats` / `saveCacheRule` / `purgeCache` 全链路。
- 仍未做（与二期边界一致）：增量统计持久化、条件缓存（`Cache-Control` / `ETag` 细粒度语义）、分布式缓存（明确不做）。
- 旧 NestJS「Rust 预览数据面」（`packages/engine`）不在本次范围；五进程默认入口已由 `rp-engine` 承载缓存，不再需要 `cache` 回退位。
