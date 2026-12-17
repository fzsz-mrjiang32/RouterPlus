---
id: 0004
violates: C8.4
expires: 2027-06-30
owner: frontend
---

# 前端只有类型检查，没有四条关键交互测试

## 违反的条款

C8.4：前端至少覆盖四条关键交互：登录、规则保存、流量筛选、封禁/解封；不追求覆盖率百分比。

## 现状（证据）

- `frontend/package.json` 只有 `dev` / `build` / `preview` / `gen:api`，**没有测试脚本**，也没有 vitest / playwright 依赖。
- CI 的第 6 道闸只跑 `vue-tsc --noEmit && vite build`：类型与构建能过，但「点击保存后规则真的出现在列表里」没有任何自动化证据。
- 前端共 11 个视图（`frontend/src/views/*.vue`），主要逻辑是表单 + API 调用，最容易被「字段改名/错误体变化」悄悄打断。

## 为什么允许

- rewrite 版前端还没接测试框架；先把后端 e2e 与门禁建起来，前端测试需要先决定「组件测试（vitest + @vue/test-utils）还是端到端（playwright）」。
- 本轮改动没有触碰视图逻辑（只改了 `api/index.ts` 的错误解析），风险集中在错误提示文案。

## 风险

- 登录守卫、规则表单校验、流量筛选参数、封禁/解封按钮这类交互回归只能靠手点。
- 后端错误体从 `{"error":"文案"}` 改成 `{"error":{"code","message"}}` 这类契约变更，前端只能靠类型检查发现「形状变了」，发现不了「提示变空了」。

## 到期时间与补救计划

- 到期：**2027-06-30**。
- 计划：
  1. 引入 vitest + @vue/test-utils + msw（或 mock `api` 模块），先覆盖登录成功/失败、规则保存 422 字段提示、流量筛选参数、封禁与解封四条；
  2. CI 第 6 道闸改成 `pnpm test && pnpm build`；
  3. 断言错误提示读取的是 `error.message`（防止契约变更后出现空提示）。
- 关闭条件：`pnpm test` 在 CI 里全绿，四条用例名写进本文件。
