# 能力模型：四种状态，没有第五种

> 契约 v1 §1 与 §10 的落地说明。`capabilities.yaml` 是唯一登记处，`cargo xtask capabilities check` 是唯一裁判。

## 为什么需要这张表

旧实现的教训是：界面上有开关、接口返回 200，但数据面什么都没做（`compat_ok`、Under Attack、Pages、Workers）。用户点下去看到「保存成功」，然后发现问题依旧——这属于**假成功**，比缺功能更伤信任。

所以新规则是：**每个用户可见的东西必须属于四种状态之一**，并且状态能被机器验证。

| 状态 | 含义 | 机器要求 | 用户看到什么 |
| --- | --- | --- | --- |
| `implemented` | 真的能用 | 必须写 `plane`（代码位置）+ `e2e`（测试函数名） | 正常控件 |
| `degraded` | 能用但缺一块 | 必须写 `reason`，且页面 `.vue` 里出现能力 id（黄条/角标） | 控件 + 显式说明缺什么 |
| `planned` | 计划做，还没做 | 必须写 `issue`；对应路由/页面不得已上线 | 禁用控件 + 「未实现，见 #issue」 |
| `retired` | 明确不提供 | 必须写 `reason` + `replacement`（可为 `null`）；路由/页面必须真的不存在 | 看不到入口 |

## 怎么加一个新能力

1. 写代码（数据面 + 接口）。
2. 在 `backend/tests/api.rs` 加一条 e2e，函数名就是断言名（例如 `cert_acs_issue_flow`）。
3. 在 `capabilities.yaml` 加一条 `implemented`，填 `surface`（`console:<路由名>` / `rest:<路径>`）、`plane`（`文件:符号`）、`e2e`、`since`。
4. 前端若是新页面：在 `frontend/src/router/index.ts` 加路由（`name` 与 `console:` 一致）、在 `views/` 建 `XxxView.vue`。
5. `cargo xtask check` 必须全绿。

## 怎么下线一个能力

按 §10 的五项：

1. 删掉前端入口（路由与按钮），或在页面上给「已下线」说明；
2. 后端路由改为 410（`AppError::Gone`，带 `capability` 字段），或直接删除；
3. `capabilities.yaml` 改为 `retired` + `reason` + `replacement`；
4. 数据表保留还是清理，写进迁移说明；
5. release note 的「能力变化」段写明。

`retired` 的能力如果路由还在，检查会失败——「下线不彻底」和「假成功」是同一种病。

## 常见错误（检查会直接指出）

| 现象 | 检查输出 |
| --- | --- |
| 加了路由没登记 | `路由 /api/x 没有登记在任何能力里（C1.1 界面有、登记无）` |
| 登记了但代码里没有 | `声明了 rest:/api/x，但路由表里没有这条路由` |
| implemented 没写 e2e | `status=implemented 缺少 e2e（C1.2）` |
| 写了 e2e 名字但测试不存在 | `e2e `xxx` 在 backend/tests 里找不到（C8.2）` |
| 空实现返回 ok | `backend/src/admin/x.rs:foo 返回 {"ok": true} 但没有登记（C1.5）` |
| 页面文件存在但没路由 | `视图 FooView.vue 没有对应的前端路由（孤儿界面）` |

## 与模型（schema）的关系

`capabilities.yaml` 描述「界面/接口有什么」，`schema/rp.model.yaml` 描述「数据结构是什么」。两者都不允许出现第二份定义：

- 字段 → `schema/rp.model.yaml` → `backend/src/models_gen.rs` → OpenAPI → `frontend/src/api/schema.d.ts`；
- 能力 → `capabilities.yaml` ⇄ 路由表 / 前端路由 / e2e 测试。

`cargo xtask check` 把这两条链一起校验，任何一侧漂移都会红。