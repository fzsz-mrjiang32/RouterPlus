# 设计稿：集群（master / slave）

> 状态：**一期已实现（v2.0.0-a14）**；**二期部分落地（v2.0.0-b2）**：增量同步（diff/patch）、跨节点统计聚合已实现；多 master 选主、配置变更审计广播、快照注入代理热路径仍未做。以下为设计原文，实现与设计的差异在文末「实现说明」标注。

## 目标与边界

RP++ 当前是单机单进程（管理后端 NestJS 同时承担控制面与数据面）。集群要解决的问题：

- 多台机器共用一份规则 / 站点 / 策略配置，改一次全集群生效；
- 控制面集中观测各节点健康与流量统计；
- 某节点宕机时不影响其它节点继续服务。

**非目标**（本期不做）：跨节点请求级负载调度、分布式规则匹配的强一致、多 master 选主。先做"单 master + 多 slave 的配置下发与状态汇总"这一最小闭环。

## 角色

| 角色 | 职责 | 数据面 |
|---|---|---|
| master | 持有权威配置（SQLite 主库），提供下发 API，汇总 slave 状态 | 可同时是数据面节点 |
| slave | 启动后向 master 注册，拉取配置快照，本地只读运行，定期心跳 + 上报统计 | 是 |

一个集群恰好一个 master。slave 不写本地配置库（避免双写冲突），所有配置变更走 master 的 GraphQL/REST。

## 身份与认证

- 每个节点一对 `nodeId`（cuid）+ 密钥（部署时生成，写入 `.env` 的 `RP_NODE_ID` / `RP_NODE_TOKEN`，不落库、不进配置导出）。
- master 维护允许的 nodeId 白名单（`ClusterNode` 表：`nodeId` / `name` / `tokenHash` / `role` / `lastSeenAt` / `status`）。
- 所有集群内部接口走 HTTPS + token（HMAC 或 Bearer），复用现有 `api-key.guard.ts` 的模式：`npk_` 改为 `rpnode_` 前缀，权限位独立（`cluster:sync` / `cluster:report`）。

## 同步协议（最小闭环）

```
slave 启动
  → POST /cluster/register { nodeId, version, versionCode, listenAddr }   (Bearer token)
  ← { clusterId, configVersion }
  → GET  /cluster/snapshot?since=<configVersion>   (增量)
  ← { config: { rules, sites, strategies, ... }, configVersion }
  → 本地应用快照（内存态，落只读缓存库），开始服务
  → 每 5s POST /cluster/heartbeat { nodeId, stats, configVersion }
  → 每 30s GET /cluster/snapshot?since=... 拉取增量
```

- **configVersion**：master 每次配置变更自增的整数。slave 只接受更高版本，避免乱序。
- **增量 vs 全量**：首版只做全量快照（配置量小，规则/站点通常百级）；`since` 参数预留，返回 304 表示无变化。增量按表 + updatedAt 过滤留待二期。
- **应用失败**：slave 应用快照失败时保持上一版本可用配置，上报 `lastError`，不自杀。
- **master 不可达**：slave 用最后一份快照继续服务（降级为"离线只读"），心跳恢复后自动追平。绝不因为连不上 master 而停止代理——可用性优先。

## 数据面与引擎

- 每个节点独立运行自己的数据面（nest 稳定内核或 Rust 预览引擎），集群不改变单节点代理链路。
- 引擎档位、OTA 更新源等节点级配置是否随集群下发：默认**否**（节点自治），通过 `RP_CLUSTER_SYNC_ENGINE=1` 显式开启。
- OTA 升级按节点单独进行：master 提供统一版本信息，slave 各自执行 `update.sh`（复用现有 OTA 信任链，不做集群内推送二进制）。

## 故障切换

- 本期 master 是单点：master 宕机时 slave 离线只读、继续服务，但不接受配置变更。
- master 恢复后 slave 自动重新注册并追平快照。
- 多 master / 自动选主（Raft）列为二期，不在本设计落地范围。

## 管理 UI（设想）

- 设置新增"集群"分类：角色切换（单机/master/slave）、节点列表（名称/角色/版本/状态/最后心跳/统计）、添加节点（生成 token）、配置版本号。
- "更多功能 → 运行概览"增加集群节点健康摘要（在线数 / 离线数）。

## 数据模型（新增表）

```prisma
model ClusterNode {
  id           String   @id @default(cuid())
  name         String
  role         String   // master | slave（master 通常只有一条自身记录或省略）
  tokenHash    String
  status       String   @default("offline") // online | offline
  configVersion Int     @default(0)
  lastSeenAt   DateTime?
  createdAt    DateTime @default(now())
}
model ClusterState {
  key   String @id      // "configVersion" 等
  value String
}
```

## 分期

1. **一期（本设计）**：主从注册、全量快照下发、心跳、状态汇总、离线只读降级、管理 UI 骨架。
2. **二期**：增量同步、多 master 选主、配置变更审计广播、跨节点流量聚合查询。

## 风险与验证点

- 快照里是否包含密钥类字段（API key 明文、JWT secret）：**必须排除**，只下发可安全复制的配置。
- slave 本地只读库的迁移与主库版本不一致：下发快照携带 `schemaVersion`，不匹配则拒绝应用并告警。
- 时钟漂移影响 configVersion/心跳判定：只用版本号与 lastSeenAt 相对时间，不依赖严格时钟一致。

---

## 实现说明（v2.0.0-a14 一期）

一期代码已落地，以下为与设计的对应关系与差异：

- **数据模型**：新增 `ClusterNode` / `ClusterState`（迁移 `20261226000000_cluster`），字段与设计稿一致，额外记录 `lastError` / `version` / `versionCode` / `listenAddr` 便于状态汇总。
- **身份与鉴权**：`src/cluster/token.ts` 生成 `rpnode_` token、存 sha256 哈希、恒定时间比较；`node-token.guard.ts` 校验内部接口，独立于 JWT / API key。明文 token 只在「添加节点」时返回一次。
- **同步协议**：`cluster.controller.ts` 提供 `register` / `snapshot` / `heartbeat`；`cluster.service.ts` 管理配置版本（ClusterState.configVersion）与全量快照；`slave-sync.service.ts` 在 `RP_CLUSTER_ROLE=slave` 时激活，注册 → 拉快照 → 心跳追平，master 不可达时保留上一版快照降级离线只读，`schemaVersion` 不匹配或版本乱序时拒绝应用。
- **安全底线**：`snapshot.ts` 用**白名单**抽取可下发配置（`SAFE_CONFIG_FIELDS`），API key / JWT secret / OTA 分享码 / node token 哈希等敏感字段一律不进快照。
- **管理 UI**：设置页新增「集群」分类（`components/ClusterPanel.vue`），含节点列表、添加/移除、配置版本发布、明文 token 一次性展示。
- **数据面接入边界**：一期 slave 通过 `SlaveSyncService.getSnapshot()` 暴露已应用快照，但**尚未把快照规则注入代理热路径**——即 slave 目前完成配置同步与状态闭环，规则实际生效的联动留待二期接入点（设计稿"数据面与引擎"一节）。这是有意的边界，避免一期改造代理链路引入回归。
- **节点级配置**：引擎档位 / OTA 源默认不下发（节点自治），`RP_CLUSTER_SYNC_ENGINE` 尚未实现；OTA 仍按节点单独升级。

---

## 实现说明（v2.0.0-b2 二期）

### 1. 增量同步：内存基线 diff

一期每次版本变化都重传整份快照。二期改为「master 缓存上一版快照做基线，按需算 diff」：

- `src/cluster/snapshot-diff.ts`：`diffSnapshots(base, next)` / `applySnapshotPatch(base, patch)` / `canApplyPatch(patch, …)`，全部纯函数。
- 每张表按 `id` 比对，产出 `added / updated / removed`（删除只带 id）；配置块变化才整块下发。
- 字段顺序差异用 `stableStringify` 归一，不会被误判成变更。

**为什么不用「按表 updatedAt 过滤」**（设计原文的设想）：

- `updatedAt` 过滤拿不到**删除**——删掉的规则不会再出现在查询结果里，slave 会一直留着它；
- 补删除就得引入墓碑表或软删除，改动面和现有 CRUD 冲突；
- 快照本身是白名单字段的内存结构，一次全量 diff 的成本远低于一次 SQLite 写。

**回退策略（正确性优先）**：`snapshotSince(since)` 返回三种结果——同版本 `unchanged`、命中基线 `patch`、其余（版本过旧 / 基线缺失 / 表内出现无 id 记录）`full`。slave 收到不可应用的补丁（基线版本不符、schema 不匹配）会主动 `?since=-1` 拉一次全量。**增量是优化，不是正确性依赖。**

### 2. 跨节点统计聚合

- slave 心跳新增 `stats`（`buildStats()`）：`uptimeSec / memRssMb / rules / sites / pages / workers` 来自快照规模，`requests / bytesIn / bytesOut / errorRate` 来自 `TrafficService.stats(24)`（24h 窗口，与概览页同口径，自带 2.5s 单飞缓存）。
- master 侧 `sanitizeNodeStats()` 只落白名单数值键（`STATS_KEYS`），任意 JSON 不会把表撑大；`ClusterNode.stats` 存 JSON 文本。
- GraphQL：`clusterTraffic` 返回 `{ nodes[], totals{requests,bytesIn,bytesOut,online,total} }`，**只累加在线节点**（离线节点的旧数据不计入，避免把几小时前的流量算成当前）。
- `TrafficService` 标 `@Optional()` 注入：裁剪部署或单测里没有流量服务时照常心跳，只是不带流量字段。

### 3. 仍未实现（保持二期边界）

- **多 master / 选主（Raft）**：仍是单 master 单点，master 宕机时 slave 离线只读。
- **配置变更审计广播**：配置变更仍需手动 `bumpClusterConfigVersion`，没有审计事件流。
- **快照注入代理热路径**：一期就标为边界，二期仍未做——slave 完成同步与状态闭环，但规则实际生效仍需等数据面接入点。**这也意味着上面的 `requests/bytesIn` 统计是 slave 自己数据面的流量，不是 master 下发规则的流量。**
