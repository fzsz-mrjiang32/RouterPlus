# UI 重构：UnoCSS 令牌化 + Naive UI 渐进迁移（v2.0.0-b2）

## 背景与目标

`docs/diagnostics/memory-cpu-2026-12-14.md` 之后，用户提出「为避免手写 CSS 造成不一致，重构 UI，使用 HeroUI 之类的 UI 库」。

先厘清一个技术事实：**HeroUI 是 React + Tailwind + Radix 生态的组件库**，无法直接用于本项目的 Vue 3 前端；强行使用等于把整个前端迁到 React。项目当前技术栈是 **Vue 3.5 + Vite + Element Plus 2.8.8 + Pinia**。

进一步审计发现真正的问题根源：

- 项目**已经有 UI 库**（Element Plus），且 `styles/element-overrides.css`（646 行）已把 EP 组件样式对齐到设计令牌；
- 不一致来自 **70 个 Vue 组件里 65 个各写 `<style>`**，硬编码颜色/间距/字号，绕过令牌（历史上出现过同屏五档字号、三种按钮高度）；
- 已有 `scripts/check-design-tokens.mjs` 守卫 + `style.css` 令牌体系（`--ink/--accent/--sp-*/--ctl-*/--text-*`），但只拦新增，不消除存量。

因此确定 **1+2 双轨方案**（用户确认）：

1. **阶段 A — UnoCSS 令牌化**：把现有设计令牌接入 UnoCSS theme，用原子类 + 语义 shortcuts 写样式，从源头杜绝硬编码；
2. **阶段 B — Naive UI 渐进迁移**：引入 Naive UI 组件库，通过兼容层把 Element Plus 的消息/对话框 API 平滑切换，再逐步迁移控件。

> 目标不是一次性重写 70 个组件（那会在无端到端视觉复核的条件下引入大量回归），而是**建立一套「不可能写出不一致样式」的基础设施 + 完成最大迁移面的示范**，后续可按组件逐个收敛。

---

## 阶段 A：UnoCSS 令牌化

### 配置（`packages/web/uno.config.ts`）

UnoCSS theme **不写任何字面量**，全部引用 `style.css` 的 CSS 变量：

| UnoCSS 维度 | 映射 | 效果 |
|---|---|---|
| `theme.colors` | `ink/ink-2/muted/line/surface/bg/accent/ok/bad/warn/...` → `var(--xxx)` | 深色/OLED/自定义 accent 自动生效 |
| `theme.fontSize` | `2xs/xs/sm/md/lg/xl/2xl/huge` → `var(--text-*)` | 字号阶梯唯一来源 |
| `theme.spacing` | `sp-1..7` → `var(--sp-*)` | 4px 间距标尺 |
| `theme.borderRadius` | `hero/card/tile/panel` → `var(--radius-*)` | 五档圆角 |
| `theme.boxShadow` | `card/soft` → `var(--shadow-*)` | 统一阴影 |

语义 shortcuts：`ui-card` / `ui-tile` / `ui-panel` / `ui-title` / `ui-row` / `ui-between` / `ui-badge-ok` 等，组件优先用语义类。

**关键性质**：因为所有类最终都编译成 `var(--token)`，所以浅色/深色/OLED/控件密度切换**天然生效**——新样式不可能再出现「硬编码浅色在深色下闪白」的历史问题。

### 接入（`main.ts` / `vite.config.ts`）

- `main.ts` 在 `style.css` 之前引入 `virtual:uno.css`，让既有 scoped 样式仍可覆盖；
- `vite.config.ts` 的 `plugins` 加入 `UnoCSS()`；
- **未引入 reset**：现有 `style.css` 已有基础重置，避免 reset 冲击 Element Plus。

### 示范重构（PageHeader.vue）

把原先硬编码在 `style.css` 的 `.page-head/.page-title/.page-sub/.head-actions`（裸 px 间距与字号）迁移为组件内联的 UnoCSS 原子类，并删除 `style.css` 中对应全局类与移动端媒体查询。响应式行为用 `lt-md:` 变体表达（对应原 `max-width:767px`）。

验证：构建产物中生成 `.gap-sp-4{gap:var(--sp-4)}`、`.text-2xl{font-size:var(--text-2xl)}` 等，令牌守卫顺带修复了 1 条历史裸字号违规。

---

## 阶段 B：Naive UI 渐进迁移

### 兼容层（`packages/web/src/ui/feedback.ts` + `feedback-core.ts`）

全站 **412 处 `ElMessage` + 68 处 `ElMessageBox`** 是最大的迁移面。若逐个改调用会和 Element Plus API 产生大量差异风险。兼容层做法：

> 导出与 Element Plus **同名同签名**的 `ElMessage` / `ElMessageBox`，调用方**只改 import 源、不改一行调用**。

- `ElMessage.success/error/warning/info(content)` → Naive `createDiscreteApi` 的 `message.*`；
- `ElMessageBox.confirm(msg, title, opts)` → `dialog.*`，**确认 resolve、取消/关闭 reject(`MessageBoxCanceled`)**，对齐 Element Plus 的 `try/catch` 取消语义；
- `ElMessageBox.prompt(...)` → resolve `{ value }`，支持 `inputValue/inputPlaceholder/inputPattern/inputType=textarea`，不匹配 pattern 时保持弹窗并提示；
- `ElMessageBox.alert(...)` → 支持 `dangerouslyUseHTMLString`（AboutView 的 LICENSE 弹窗）。

实现要点：

- `createDiscreteApi` 在**组件树外**创建 message/dialog（无需 Provider 包裹），懒初始化确保 DOM 就绪；
- 纯映射逻辑（type 分派、pattern 校验、选项转换、textarea 映射）抽到 `feedback-core.ts`，可单测；
- **主题同步**：`configProviderProps` 传 `computed ref`，`syncDiscreteTheme(dark, accent)` 在主题/强调色变化时更新，离散 API 与全局控件共用同一套主题。

已批量切换 **36 个文件**的 import（混合 import 如 `ElDropdown + ElMessage` 已正确拆分，真实 UI 组件仍从 `element-plus` 导入）。

### 主题桥接（`ui/naive-theme.ts` / `App.vue`）

- `buildNaiveLightTheme(accent)` / `buildNaiveDarkTheme(accent)` 根据用户当前强调色动态生成 Naive 覆盖，成功/警告/危险色用令牌值；
- `App.vue` 用 `NConfigProvider` 包裹根视图（在 `el-config-provider` 内），`:theme` 随深浅模式切换、`:theme-overrides` 随 accent 变化；
- `watch([mode, accentColor])` 同步离散 API 主题。

> 这样 Element Plus 与 Naive UI 两库控件在浅色/深色/自定义强调色下都是同一套颜色，避免「两套蓝」——正是用户要解决的「不一致」。

### 控件迁移示范（ApiDocsPanel.vue）

把 4 个 `el-input` 迁移为 `NInput`（password/textarea/clearable 对齐），并把 method 徽标的硬编码颜色（`#0f9d6b`/`#2f5cf6`/`#b45309`/`#e0483f`）改为令牌 `var(--ok)/--accent/--warn/--bad` + `color-mix` 透明底。

---

## 验证结果

| 验证项 | 结果 |
|---|---|
| `pnpm --filter web lint`（vue-tsc） | ✓ 通过 |
| `pnpm --filter web test`（feedback-core 单测） | ✓ **11 项通过** |
| `pnpm --filter web lint:tokens` | ✓ 无新增违规，修复 1 条历史违规 |
| `pnpm --filter web build` | ✓ 通过，生成 `feedback-*.js` chunk |
| **Chromium headless 浏览器烟测** | ✓ **10 项通过**（两轮）：ElMessage 渲染、confirm resolve/reject、prompt `{value}`/初值/textarea、主题切换后消息与对话框仍工作 |

浏览器烟测用 Vite dev server + `chromium --headless --dump-dom` 驱动，验证了 `createDiscreteApi` 的真实 DOM 行为（这是纯逻辑单测覆盖不到的部分）。

---

## 后续迁移指南（未完成部分）

当前是**渐进迁移中间态**：消息/对话框走 Naive UI，`ApiDocsPanel` 控件走 Naive UI；其余 39 个文件的 `el-button/el-input/el-select/el-table/el-dialog` 等仍用 Element Plus。

后续按组件逐个迁移：

1. 简单控件优先：`el-switch → NSwitch`、`el-input → NInput`、`el-button → NButton`（注意 `type` 语义差异：EP 的 `primary/success/danger` 对应 Naive `primary/success/error`）；
2. 表格/表单最后：`el-table` 的列模型与 `NDataTable` 的 `columns` 数组差异大，`el-form` 校验规则格式不同，需整页重写并配套视觉复核；
3. 每迁移一个组件，跑 `lint:tokens` + `build` + 真机截图比对；
4. 全部迁移完成后，可从 `package.json` 移除 `element-plus` 依赖与 `element-overrides.css`，并清理 `vite.config.ts` 的 `vendor-element` 分包。

**迁移期一致性保障**：两库主题已桥接同一套 accent/深浅色令牌（见上文），因此过渡期不会出现明显的视觉分叉。

---

## 阶段 A 续作：存量硬编码清零（v2.0.0-b2 第二批）

首批只做了 PageHeader 一个示范，`ui-*` shortcuts 的实际使用面仍是 0，65 个组件里 1.7k 处裸 px 照旧——「统一」没有真正落到存量上。第二批把这件事做实：

### 1. 令牌化 codemod（`scripts/unify-design-tokens.mjs`）

对 61 个 `<style>` 块的裸 px 做「就近取档」映射，写盘前可 `--dry` 预览：

| 维度 | 映射 | 档位 |
|---|---|---|
| `font-size` | `--text-*` | 10/11/12/13/15/18/22/34 |
| `gap` / `row-gap` / `column-gap` / `padding*` | `--sp-1..7` | 4/8/12/16/20/24/32 |
| `border-radius` | `--ctl-radius-sm` / `--ctl-radius` / `--radius-panel|tile|card|hero` | 8/10/14/16/20/24 |

并列值（10.5/11.5/12.5、10、12）的取舍规则：**字号与圆角取小、间距取大**——字号取小避免正文被放大挤掉信息密度，间距取大避免元素被挤在一起。

**刻意不动的边界**（写进脚本注释，避免后人误以为是漏网）：

- 小于最小档的值（间距 <4px、圆角 <8px、字号 <10px）：发丝级微调，映射到 4px/8px 会明显改观感；
- `border-radius: 999px`（药丸/圆形）与 `50%`（正圆）；
- `font-size: 14px`（正文基准，守卫已白名单）；
- 颜色字面量 `#xxx`：需要语义判断（浅色 tint 在深色主题下应走 `color-mix`），自动替换风险高，留待逐组件迁移。

结果：**替换 1692 处**（sp 995 / text 529 / radius+ctl 168），61 个文件。

### 2. 守卫扩容（`scripts/check-design-tokens.mjs`）

原守卫只查 `font-size` 与控件高度，所以「间距/圆角不统一」根本拦不住。现在新增：

- 间距必须落在 4px 标尺上（<4px 的发丝微调、>32px 的页面级布局偏移豁免）；
- 圆角必须落在圆角阶梯上（<8px、999px、50% 豁免）。

**基线从 519 条清到 0 条**（`design-token-baseline.json` 现在是 `[]`）：历史债务全部还完，从此任何新增硬编码都会直接 exit 1。已实测：注入 `gap: 10px; border-radius: 12px; font-size: 12.5px` 三条，守卫全部拦下。

### 3. 首个原子类组件（SectionTabs.vue）

33 行 scoped CSS → 原子类，`uno.config.ts` 补 `rounded-ctl` / `rounded-ctl-sm` 两档圆角（对齐 `--ctl-radius`）。

顺带记下一个 UnoCSS 的硬边界：**伪元素规则（`::-webkit-scrollbar`）不要用任意变体写**。`[&::-webkit-scrollbar]:(hidden)` 会被 UnoCSS 转成非法选择器（构建出 `css-syntax-error`），这类规则只能留在 `<style scoped>` 里。SectionTabs 因此保留了 4 行 scoped 样式，并在组件里写明原因。

### 4. 验证

| 验证项 | 结果 |
|---|---|
| `pnpm --filter web lint:tokens` | ✓ 当前 0 条 / 基线 0 条 / 新增 0 条（原 519 条已清零） |
| `pnpm --filter web build` | ✓ 通过（`vue-tsc` + vite） |
| `pnpm --filter web test` | ✓ 11 项通过 |
| 守卫回归自测 | ✓ 注入 3 条违规全部被拦 |

---

## 相关文件

- 新增：`packages/web/uno.config.ts`、`packages/web/src/ui/{feedback,feedback-core,naive-theme}.ts`、`packages/web/test/feedback-core.spec.ts`
- 新增（第二批）：`scripts/unify-design-tokens.mjs`
- 修改：`packages/web/src/{main.ts,App.vue,style.css,vite.config.ts}`、36 个组件的 import、`ApiDocsPanel.vue`、`PageHeader.vue`
- 修改（第二批）：61 个组件的 `<style>` 令牌化、`scripts/check-design-tokens.mjs`、`scripts/design-token-baseline.json`（清空）、`packages/web/uno.config.ts`、`SectionTabs.vue`
- 依赖：`unocss@^66.14`、`@unocss/reset@^66.14`、`naive-ui@^2.45.3`
