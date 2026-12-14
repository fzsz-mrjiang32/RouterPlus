# 内存 / CPU 真实压测报告（2026-12-14）

## 结论先行

| 检查项 | 结论 |
| --- | --- |
| SSE / stats 路径内存泄漏 | **无**。强制 GC 后 heapUsed 仅 +0.9MB（噪声级） |
| 真实场景 CPU 占用 | **健康**。20 个 SSE 连接（每 3 秒一帧）下 CPU 仅 0.4~0.8% |
| 全速压测 CPU | 8 并发 × 42 万次 `/health` 打满 CPU 属预期（客户端与服务端争抢同机），非空转 |
| 三个无界 Map | **理论隐患**，已加固为有界（限流桶 / 两个写库节流表） |

## 方法

### 1. 真实负载 + RSS/CPU 采样

工具：`scripts/diag/load-and-sample.mjs`。启动隔离的 server 实例（独立端口 18080、临时 SQLite DB、关 TLS），用两类负载组合：

- **SSE 长连接**：20 个连接每 3 秒收一帧概览统计（`traffic.stats(24)` 的真实路径），每 8 秒全部断开重连，专门暴露未清理的定时器/监听器。
- **高频 `/health`**：8 并发循环，压事件循环与基础路由。

采样 `/proc/<pid>/status` 的 `VmRSS` / `VmHWM` 与 `/proc/<pid>/stat` 的 utime+stime，每 2~4 秒一行，结尾做稳态窗口（跳过预热期）的线性拟合斜率。

### 2. 强制 GC 前后对比（判定泄漏的金标准）

工具：`scripts/diag/gc-probe.mjs`，通过 Node inspector (CDP) 调用 `HeapProfiler.collectGarbage` 并读 `process.memoryUsage()`。

- 真泄漏：GC 后对象仍被持有，heapUsed 逐轮抬升不回落。
- 正常缓存：GC 后回落到基线附近。

## 数据

### 负载下 RSS（稳态窗口，仅 SSE）

| 时间 | RSS | CPU |
| --- | --- | --- |
| t=6s | 145.8 MB | 0% |
| t=24s | 148.7 MB | 0.7% |
| t=48s | 150.1 MB | 0.7% |

42 秒 Δ 4.3MB，峰值 VmHWM 298MB（历史高位，Node 未立即归还 OS）。

### 强制 GC 对比（关键结论）

| 指标 | 压测前 GC 基线 | 压测后 GC | 差异 |
| --- | --- | --- | --- |
| heapUsed | 36.5 MB | 37.4 MB | **+0.9 MB** |
| heapTotal | 39.1 MB | 39.8 MB | +0.7 MB |
| external | 3.5 MB | 3.5 MB | 0 |

280 帧 SSE + 反复建连断连后，GC 后堆仅涨 0.9MB —— 对象都能回收，**无泄漏**。

### RSS 斜率为何看起来"像泄漏"

`load-and-sample` 初版把启动预热期（0~4s 的 JIT / 堆爬升）算进斜率，得到 84 MB/min 的假象；仅 SSE 场景也得到 4~7 MB/min。但：

1. RSS 在 145~150MB 之间小幅浮动，GC 后回落到 139MB；
2. `VmHWM`（峰值）始终 298MB 不变，说明没有连续增长；
3. 强制 GC 的 heapUsed 几乎不变。

结论：这是 V8 向 OS 归还内存的时机差 + statsCache 正常缓存，不是泄漏。脚本已加入 `--warmup` 稳态窗口参数，避免误报。

## 静态审计发现与加固

进程级缓存逐一审计：绝大多数有 MAX 上限 + LRU/prune（live-credentials 500、ip-geo 5000/2000、condCache 500、compileCache 100、globCache 500、response-cache 200、NonceStore 60s prune、auth.ipState prune）。

发现三个无上限 Map，增长由**管理操作**而非每请求驱动，正常量级极小，但异常场景下会单调增长，已加固：

| 位置 | 问题 | 加固 |
| --- | --- | --- |
| `KickService.rates` | 不同 adminId 持续新增限流桶不清 | 512 上限 + 过期桶清理 |
| `ApiKeyService.touchedAt` | 删除密钥后节流条目残留 | 删除时同步清理 + 2048 上限 |
| `AdminSessionService.touchedAt` | 单点登录会话切换后旧 sid 残留 | 256 上限 |

回归测试：`packages/server/test/memory-bounds.spec.ts`（4 项）。

## 复现方式

```bash
# 1) 准备隔离 DB（避免污染仓库 DB）
cp packages/server/prisma/data/rpplus.db /tmp/rpplus-diag/rpplus.db
cd packages/server && DATABASE_URL="file:/tmp/rpplus-diag/rpplus.db" npx prisma migrate deploy --schema prisma/schema.prisma

# 2) 启动（带 inspector 以便 GC 探测）
DATABASE_URL="file:/tmp/rpplus-diag/rpplus.db" ADMIN_PASSWORD=DiagPass12345 \
  PORT=18080 TLS_ENABLED=0 DEFAULT_PROXY=0 EVENTS_LOCAL_BYPASS=1 \
  JWT_SECRET=diag-test-secret-32bytes-minimum-ok DATA_DIR=/tmp/rpplus-diag \
  node --expose-gc --inspect=9239 dist/main.js

# 3) GC 基线
node scripts/diag/gc-probe.mjs --port 9239 --label baseline

# 4) 压测（替换 <pid> 为监听 18080 的 node 进程）
node scripts/diag/load-and-sample.mjs --url http://127.0.0.1:18080 --pid <pid> \
  --seconds 50 --sse 20 --health-concurrency 0 --rotate-every 8 --interval 3 --warmup 6

# 5) 压测后 GC 对比
node scripts/diag/gc-probe.mjs --port 9239 --label after-load
```
