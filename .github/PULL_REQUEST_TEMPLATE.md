## 改了什么

（一句话；对应能力 id：`<capability>`）

## 契约核对

- [ ] 能力登记已更新（C1.1）：`capabilities.yaml` 里的状态与真实代码一致
- [ ] 无假成功：未实现走 501，下线走 410（C1.5）
- [ ] 模型改动只改 `schema/rp.model.yaml`，并跑了 `cargo xtask model gen`（C2.1）
- [ ] 迁移成对 up/down，且没有修改已发布的迁移（C4.1）
- [ ] 新增/修改能力有 e2e 断言（C8.2），断言名已写进 `capabilities.yaml`
- [ ] 文档与代码同 PR（C9.6）

## 证据

- 本地跑的闸（贴结论）：
  - [ ] `cargo xtask check`
  - [ ] `cargo test`（backend）
  - [ ] `pnpm build`（frontend）
- red → green：
- e2e 断言名：
- 回滚方式（命令 / 反向迁移）：
- waiver（如需要，`docs/waivers/NNNN.md`）：

## 评审十问（自查）

1. 这个界面元素在 `capabilities.yaml` 里吗？状态是真的吗？
2. 有没有「返回成功但没做事」的路径？
3. 字段是不是又在第二处定义了一遍？
4. 优先级/动作链语义有没有被顺手改动？golden diff 在哪？
5. 迁移能回滚吗？回填失败会怎样？
6. 安全路径和批量路径抢队列了吗？
7. trace 还能回答「为什么没命中」吗？
8. 新能力的 e2e 断言叫什么？
9. 文档和代码在同一个 PR 吗？
10. 三个月后的人只看这个 PR，能接手吗？