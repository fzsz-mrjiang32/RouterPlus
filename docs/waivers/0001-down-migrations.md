---
id: 0001
violates: C4.1
expires: 2027-06-30
owner: backend
---

# 迁移只有 up，没有 down

## 违反的条款

C4.1：所有结构变更走 `migrations/NNNN_*.sql`，**成对提供 up / down**；禁止修改已发布的迁移文件。

## 现状（证据）

```
backend/migrations/0001_init.sql
backend/migrations/0002_security.sql
```

`sqlx::migrate!` 只认单向迁移，没有 down 文件、也没有回滚命令。当前 0001/0002 建的都是新表，回滚的实际含义是「删表 + 删数据」，风险高于收益。

## 为什么允许

- rewrite 版还没对外发布，没有存量部署需要回退 schema。
- 这两份迁移只做 `CREATE TABLE` / `CREATE INDEX`，没有数据回填，天然可重放（drop 后重跑即可重建）。

## 风险

- 一旦发布之后出现「迁移写错、必须回退」的场景，只能手工写 SQL 复原，且没有演练记录。
- 违反 M3「可回滚优先」，属于显式记录的债。

## 到期时间与补救计划

- 到期：**2027-06-30**（≤ 1 个 minor 周期）。
- 计划：
  1. 增加 `backend/migrations/NNNN_*.down.sql` 约定，`cargo xtask model check` 增加「每个 up 必须有同名 down」的判定；
  2. 第一个包含数据回填的迁移落地前必须补齐（回填 + down 一起评审）；
  3. 在预发环境补一次「升级 → 回滚 → 再升级」演练，结果写进 release note（C9.5）。
- 关闭条件：`xtask` 里出现 up/down 配对检查并全绿。