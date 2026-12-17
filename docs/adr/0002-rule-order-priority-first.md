# 0002. 规则匹配顺序改为「priority 优先」

- 状态：接受
- 日期：2026-12-16
- 相关条款：C3.1、C3.5、C9.4

## 背景

`rewrite` 版 `RuleSet::compile` 的排序是：

```
路径前缀长度 降序 → priority 升序 → id 升序
```

即「路径更长者绝对优先」。这带来一个可复现的反直觉结果：

```yaml
- { id: 1, match_path: /api/admin, priority: 200, action: block }
- { id: 2, match_path: /api,       priority: 10,  action: mock }
```

`GET /api/admin/users` 命中 **id=1（block）**，尽管 id=2 的 priority 是 10、语义上明确要求它先执行。用户改 priority 数值不生效，只能靠改路径长度来「抢」优先级——这就是契约里记的那条「priority 失效」。

契约 C3.1 要求的全序是：

```
priority 升序 → 路径更具体（前缀更长）优先 → id 稳定序
```

## 决策

1. `RuleSet::compile` 的排序键改为 `priority → 前缀长度（降序）→ id`。
2. 增加 golden case `golden_priority_then_specificity_then_id`，覆盖三者冲突的三种组合（priority 冲突 / 具体度冲突 / 全相同）。
3. 在 `docs/rule-semantics.md` 写死语义，并在 release note 标注「行为变更」（C3.5 / C9.4）。

## 备选方案

- **保持路径优先，只把 priority 写进文档**：旧实现的用户已经按「路径越长越优先」配置，改动会改变现网命中结果；但契约认定「priority 不生效」是缺陷而不是特性，且 neo 线尚未发布，没有迁移成本——否决。
- **改成显式 `order` 字段 + 手工排序**：表达力更强，但需要迁移、UI、校验一起改，且仍然要定义平局规则；当前 `priority` 已足够——否决（留作 C3.1 的下一次修订）。
- **运行时按需重新排序（每次请求 sort）**：热路径成本，且不解决语义问题——否决。

## 后果

- 正面：`priority` 可解释、可测试；用户能通过一个数字表达「谁先执行」，不必猜路径长度。
- 负面（显式记录的债）：与旧实现（`rust/crates` 五进程版）的命中结果在「长前缀 + 大 priority」组合下不同；旧五进程实现已从本分支移除（历史见 `v2.0.0-b3` 标签），因此不提供自动迁移工具；如果将来要合并两套配置，需要一次性 diff 脚本（记录在此，避免遗忘）。
- 回滚方式：把 `backend/src/rules.rs` 的 `sort_by` 键顺序改回 `match_path.len() → priority → id`，删除对应 golden case（`git revert` 单个提交）。

## 证据

- 单测：`rules::tests::golden_priority_then_specificity_then_id`（红 → 绿：先写测试，旧排序下第 1 个断言失败）。
- e2e：`upgrade_respects_block_rule`、`site_crud_and_proxy_pipeline` 在改动后保持通过。