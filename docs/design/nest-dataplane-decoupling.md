# 设计稿：NestJS 控制面 / 数据面解耦

> 状态：**部分实现 + 迁移设计**。Rust engine 已是独立进程并带控制面 IPC；
> 但默认 `nest` 档位的数据面仍运行在 NestJS 主进程内，尚未完全拆出。
> 本文如实记录边界、缺口与分期路径，避免"声称解耦"与实际不符。

## 1. 当前真实架构（v2.0.0-a14）

```
客户端
  │
  ▼
NestJS 入口进程（packages/server）
  ├─ 控制面：GraphQL / REST / 管理 UI / 认证 / Prisma
  ├─ 数据面判定：engineService.shouldHandle()
  │    ├─ true  → forwardToEngine() → Rust engine 进程（独立 OS 进程 + HTTP IPC）
  │    └─ false → NestJS 进程内 proxy.middleware.ts（完整数据面，2000+ 行）
  └─ Workers：worker_threads 线程池（可选 WORKER_ISOLATION=process 独立进程）
```

已经独立的部分：
- **Rust engine 数据面**：`packages/engine` 是独立二进制（`main.rs`），由 `EngineService.spawn()` 以子进程启动，控制面通过 HTTP IPC（`/control/*`）下发 rules / sites / waf / upstream，带健康检查、tier 切换、优雅停止。
- **Workers 脚本**：`worker_threads` 线程池（独立事件循环 + vm 沙箱 + 超时 terminate）；`WORKER_ISOLATION=process` 时用 `child_process.fork` 做 OS 进程级隔离。
- **集群 / CDN / WebSocket / 端口协议**：各为一期实现，边界见对应设计稿。

## 2. 未完全解耦的部分（真实缺口）

1. **`nest` 档位数据面在主进程**：默认稳定内核的代理逻辑（规则匹配、改写、WAF、缓存、流量落库）直接跑在 NestJS 入口进程里。它不是独立进程，因此：
   - 数据面的 CPU 密集操作（大 body 扫描、正则、脚本）与主进程的控制面共享事件循环；
   - 无法单独对数据面做资源限额 / 滚动重启 / 独立扩缩容。
2. **engine 能力缺口导致无法默认全量切流**：`computeDataPlaneBlockers()` 会把以下配置判为"数据面接不住"，整体回退 nest 内核：
   - 规则条件表达式（condition DSL）
   - 改写步骤中的 `script` 步（需 JS 沙箱）
   - `passthrough` 动作（改上游目标）
   - 已挂载的 Worker 脚本
   - （一期边界）集群规则注入、CDN 条件缓存、WS 帧级 mock 等
3. **流量落库双路径**：engine 路径历史上不落库，现在由 `forwardToEngine` 回读响应补录，但口径与 nest 路径仍需持续对齐（见流量详情一致性修复）。

## 3. 解耦目标架构

```
客户端 → 入口/控制面进程（薄）  ──规则/配置通过 IPC 下发──→  数据面进程（可多实例）
                                                       ├─ Rust engine（确定性规则）
                                                       └─ nest 内核数据面（抽成独立进程，承接 JS 沙箱等）
```

- 入口进程只做：认证、管理 API、配置下发、健康检查、流量聚合落库；
- 数据面进程只做：请求匹配 / 改写 / 拦截 / 转发，不碰 Prisma（KV 变更走 IPC 回入口落库）；
- 两类数据面按能力路由：确定性规则走 Rust，含 JS 沙箱的走 nest 内核数据面进程。

## 4. 分期路径

### 一期（v2.0.0-a14，已做）
- Rust engine 独立进程 + 控制面 IPC（既有）。
- Workers 进程级隔离选项（本轮）。
- 如实文档化边界（本文 + `engine-capabilities.md`）。

### 二期（设计，未实现）
- 把 `proxy.middleware.ts` 的数据面主体抽成独立入口 `packages/server/src/dataplane/main.ts`，通过 IPC 接配置与回传流量记录。
- 入口进程新增 `DataPlaneService`：spawn / 健康 / 配置下发 / 流量回收，与 `EngineService` 并列。
- 能力路由表：按规则特征选择 Rust / nest 数据面进程，替代当前"整体回退"。
- 流量落库统一：两条数据面路径都经同一 IPC 回传，消除显示口径差异。

### 三期（设计，未实现）
- 数据面多实例 + 一致性哈希分流（与集群 master/slave 二期配合）。
- 数据面独立滚动升级，入口进程零中断。
- 资源限额（每数据面进程 CPU / 内存上限）与过载降级。

## 5. 风险与约束

- **热路径回归风险最高**：抽离 2000+ 行代理逻辑必须逐能力对照测试，一期不动是正确的保守选择。
- **IPC 延迟**：每请求走 IPC 会比进程内调用多一次序列化；Rust 路径已验证可接受，nest 数据面进程需实测。
- **Prisma 连接**：数据面进程绝不直连数据库（避免多进程写冲突），所有落库经 IPC 回入口。
- **OT A/部署**：新增数据面进程需同步 `update.sh` / systemd unit / `engine-paths.ts` 路径约定。

## 6. 验证清单（二期实现时必须逐条通过）

- server 全量测试无回归；
- 两条数据面路径的流量记录字段一致（列表 vs 详情同源）；
- engine 不可用时自动回退 nest 数据面进程，再回退进程内（三级降级）；
- Workers 脚本超时被数据面进程回收，不拖垮入口；
- 独立进程被 OOM kill 后自动重建。
