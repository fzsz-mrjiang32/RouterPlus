# 设计稿：集群（master / slave）

> 状态：**设计稿，未实现**。本文给出可评审的架构方案，不含功能代码。评审通过后再分阶段落地。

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
