---
id: 0002
violates: C3.4 / C6.2
expires: 2027-03-31
owner: backend
---

# 没有逐规则 trace，回答不了「为什么没命中」

## 违反的条款

- C3.4：每次匹配必须产出 `trace: [{ruleId, matched, skippedReason, executed, durationUs}]`，且 trace 是 e2e 的断言对象。
- C6.2：每条流量摘要必须能定位到 trace；不能回答「为什么没命中」的记录不算合格。

## 现状（证据）

`backend/src/traffic.rs` 的 `TrafficEvent` 与 `traffic_logs` 表只有请求级字段（`host` / `path` / `status` / `blocked` / 耗时）。没有 `ruleId`、没有「跳过原因」、也没有分阶段耗时：

```sql
CREATE TABLE traffic_logs (
  ...
  blocked INTEGER NOT NULL DEFAULT 0,
  ua      TEXT    NOT NULL DEFAULT ''
);
```

`RuleSet::find` 返回第一条命中的规则，但不记录「谁被考虑过、为什么没选它」。用户看到 200 却不知道是「没规则」还是「规则没命中」。

## 为什么允许

- 补齐 trace 需要「数据面事件结构 + 迁移 + 摘要写入 + 前端展示 + e2e」成组改动，不能只加列了事（否则就是 68 列只写 14 列的重演）。
- 本轮迭代的目标是先把门禁与能力登记建起来（§15 第 1–4 步），trace 属于数据面语义改造，放在下一步更安全。

## 风险

- 排障仍要回到日志与复现，不能靠面板自证；「为什么没命中」只能靠人猜。
- 观测契约的核心承诺（轨迹是产品）尚未兑现，属于显式记录的债。

## 到期时间与补救计划

- 到期：**2027-03-31**。
- 计划：
  1. `0003_trace.sql`：`traffic_logs` 增加 `rule_id INTEGER NULL`、`trace TEXT NOT NULL DEFAULT '[]'`、`timings TEXT NOT NULL DEFAULT '{}'`（只加列，append-only）；
  2. 数据面：`RuleSet::find` 改为 `match_with_trace`，返回命中项 + 前 N 条被跳过的规则及原因（scope / method / path）；
  3. 摘要写入只存指针与总耗时，逐规则明细进「证据」层（tap 命中才写，C6.1/C6.3）；
  4. e2e：`trace_records_skipped_reason`（构造「方法不匹配」的规则，断言 `skippedReason`）。
- 关闭条件：上述 e2e 出现在 `capabilities.yaml` 的 `rule.trace` 能力里。