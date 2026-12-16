# 0001. 重写版的工程门禁：xtask + capabilities.yaml + 模型单一来源

- 状态：接受
- 日期：2026-12-16
- 相关条款：C1.1–C1.6、C2.1–C2.4、C5.2、C5.3、C8.5、§13、§15

## 背景

`backend/` + `frontend/` 已经跑通核心闭环（登录 / 站点 / 规则 / WAF / 封禁 / 流量 / 证书 / 账号 / API Key / 设置 / WebSocket / 压缩），但仓库里没有任何机器可判定的约束：

- 没有 CI；主干是否绿只靠人记。
- 能力状态只写在 `docs/architecture.md` 的表格里，和代码没有连接：「写了 implemented」不代表有代码、更不代表有断言。
- `Site` / `Rule` / `TrafficLog` 在 `models.rs`、`migrations/*.sql`、`Store` 的行映射里各写一遍；改一个字段要改三处，漏一处只有运行时才发现。
- 错误响应是 `{"error": "文案"}`，无法区分「校验失败」与「内部错误」；`AppError::BadRequest` 被同时用来表达「解析不了」和「字段值非法」。
- 旧实现留下的 `compat_ok`（返回 `{"ok":true}` 的空路由）、`put_settings` 静默忽略未知键、规则非法动作在编译期被 `filter_map` 丢掉——都是「保存成功但没生效」。

契约 §15 要求首个迭代只做四件事：四道门禁、能力登记、关闭假成功、冻结模型。本 ADR 记录这四件事的落地方式。

## 决策

1. **`cargo xtask`（`xtask/`，独立 crate）** 承担三项检查，扫描真实源码而不是镜像清单：
   - `capabilities check`：从 `backend/src/admin/mod.rs` 抽路由表、从 `frontend/src/router/index.ts` 抽页面、从 `backend/tests/*.rs` 抽测试函数名，与 `capabilities.yaml` 双向比对；同时把 `{"ok": true}` 的空实现、`todo!()` 列为失败。
   - `model check`：`schema/rp.model.yaml` → `backend/src/models_gen.rs` + `schema/generated/columns.json` 的逐字节比对；实体结构体只允许出现在生成物里；迁移 `CREATE TABLE` 的列与模型必须一致；`deprecated` 字段必须带 `remove_in` + `replacement`。
   - `size check`：前端单文件 < 600 行（§13）。
   - 依赖只有 `serde` + `serde_yaml`：手写 YAML 解析会把「格式错误」变成「检查静默通过」，这个风险比多一个依赖更贵（C7.5）。
2. **`capabilities.yaml` 是能力的唯一登记处**：`implemented` 必须同时有 `plane`（文件:符号）与 `e2e`（测试函数名）；`retired` 必须有 `reason` + `replacement`（没有替代写 `null`）；`planned` 必须有 `issue`，且其路由/页面不得已上线。
3. **模型单一来源**：TS 类型不另生成——链路是 `yaml → models_gen.rs → utoipa → openapi.json → schema.d.ts`，一条生成链，不产生第二份定义（M2）。
4. **错误模型**：统一 `{"error":{"code","message","field?","capability?"}}`；
   - 400 = 请求体结构错误（解析不了、未知键）；
   - 422 = 字段值非法（带 `field`，前端可直接标红）；
   - 409 = 状态冲突（最后一个管理员、内置站点）；
   - 501/410 = 未实现 / 已下线，带 `capability`。
5. **关闭假成功**：规则与 WAF 的保存期校验（`rules::validate` / `waf::validate`）拒绝任何「运行期会被静默忽略」的配置；`put_settings` 遇到未知键返回 400；控制台不再有 Under Attack / 回放 / 托管文件这类「开关写库但不生效」的入口，它们在 `capabilities.yaml` 里统一登记为 `retired`。
6. **CI 六道闸**（`.github/workflows/ci.yml`）按 §8.5 固定顺序执行，任何一道红都算红主干（C9.7）。

## 备选方案

- **只写文档约定，不上检查**：成本最低，但六个月后没人能判断「这条规则还在不在」。契约 C12.3 明确要求能机器判定的不要伪装成评审项——否决。
- **用 schema 生成 SQL 迁移**（如 sqlx-cli / sea-orm 迁移生成）：会让历史迁移不再是唯一事实来源，违反 C4.1 的 append-only 与可回放要求；只做「列清单比对」即可拿到 90% 的收益——否决。
- **额外生成一份 TS 类型**：与 OpenAPI 生成链重复，等于制造第二份定义；除非放弃 openapi-typescript——否决。
- **把 422 全部塞回 400**：改动最小、测试不用动，但前端无法区分「改哪一格」；契约 C5.3 明确要求 422 表示校验失败——否决。

## 后果

- 正面：能力、字段、文件规模三类漂移从「评审靠感觉」变成「CI 直接红」；错误响应可被前端、脚本、e2e 精确断言；改字段只需改 yaml。
- 负面（显式记录的债）：
  - `xtask` 的路由/页面扫描是文本级而不是语法级（`use` 别名、宏生成的路由扫不到）。当前路由表是单文件手写，风险可控；一旦引入宏路由，必须升级扫描器（届时在 PR 里说明）。
  - `capabilities check` 会要求每个 `implemented` 都有 e2e；这意味着「先合代码、后补测试」不再合法（这是契约想要的效果，但会降低短期吞吐）。
  - 迁移文件没有 down（sqlx 不提供反向迁移）——已登记 `docs/waivers/0001`。
- 回滚方式：本 ADR 只增加文件与检查，不改数据面行为；回滚即删除 `.github/workflows/ci.yml`、`xtask/`、`capabilities.yaml`、`schema/`，并把 `models.rs` 的结构体定义恢复为手写（`git revert` 单个提交即可）。