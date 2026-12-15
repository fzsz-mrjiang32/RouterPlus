import { defineConfig, presetWind3, transformerDirectives, transformerVariantGroup } from 'unocss';

/**
 * UnoCSS —— 令牌驱动的原子化样式层（v2.0.0-b2 UI 重构）
 *
 * 设计原则（与 style.css 里的设计令牌单一来源保持一致）：
 * 1. 所有颜色 / 字号 / 间距 / 圆角都引用 style.css 里已有的 CSS 变量（var(--xxx)），
 *    不在这里写任何字面量。这样浅色 / 深色 / OLED / 控件密度切换全部自动生效，
 *    新样式不可能再出现「硬编码颜色在深色下闪白」的历史问题。
 * 2. shortcuts 提供语义化组合（card / panel / btn / field ...），
 *    组件优先用语义类，避免每个组件重复拼原子类、也避免手写 <style>。
 * 3. 这是一层「增量」能力：既有 Element Plus 与 scoped 样式不受影响，
 *    新代码与重构代码逐步迁移到本层。
 */
export default defineConfig({
  presets: [presetWind3()],
  transformers: [transformerDirectives(), transformerVariantGroup()],
  theme: {
    colors: {
      ink: 'var(--ink)',
      'ink-2': 'var(--ink-2)',
      muted: 'var(--muted)',
      line: 'var(--line)',
      'line-soft': 'var(--line-soft)',
      field: 'var(--field)',
      bg: 'var(--bg)',
      surface: 'var(--surface)',
      'dock-bg': 'var(--dock-bg)',
      accent: 'var(--accent)',
      'accent-8': 'var(--accent-8)',
      'accent-16': 'var(--accent-16)',
      ok: 'var(--ok)',
      bad: 'var(--bad)',
      warn: 'var(--warn)',
      'hover-bg': 'var(--hover-bg)',
      'hover-line': 'var(--hover-line)',
    },
    fontSize: {
      '2xs': 'var(--text-2xs)',
      xs: 'var(--text-xs)',
      sm: 'var(--text-sm)',
      md: 'var(--text-md)',
      lg: 'var(--text-lg)',
      xl: 'var(--text-xl)',
      '2xl': 'var(--text-2xl)',
      huge: 'var(--text-huge)',
    },
    spacing: {
      'sp-1': 'var(--sp-1)',
      'sp-2': 'var(--sp-2)',
      'sp-3': 'var(--sp-3)',
      'sp-4': 'var(--sp-4)',
      'sp-5': 'var(--sp-5)',
      'sp-6': 'var(--sp-6)',
      'sp-7': 'var(--sp-7)',
    },
    borderRadius: {
      hero: 'var(--radius-hero)',
      card: 'var(--radius-card)',
      tile: 'var(--radius-tile)',
      panel: 'var(--radius-panel)',
      // 控件档：与 style.css 的 --ctl-radius(--ctl-radius-sm) 对齐，
      // 这样按钮/输入框/标签这类小圆角也能用原子类表达，不必回头写 var()。
      ctl: 'var(--ctl-radius)',
      'ctl-sm': 'var(--ctl-radius-sm)',
    },
    boxShadow: {
      card: 'var(--shadow-card)',
      soft: 'var(--shadow-soft)',
    },
    fontFamily: {
      sans: 'var(--font)',
      mono: 'var(--mono)',
    },
  },
  shortcuts: {
    // 容器
    'ui-card': 'bg-surface rounded-card shadow-card',
    'ui-tile': 'bg-surface rounded-tile shadow-soft',
    'ui-panel': 'bg-field rounded-panel',
    // 文本
    'ui-title': 'text-xl font-600 text-ink',
    'ui-subtitle': 'text-lg font-600 text-ink',
    'ui-label': 'text-sm text-muted',
    'ui-muted': 'text-sm text-muted',
    // 布局
    'ui-row': 'flex items-center gap-sp-3',
    'ui-between': 'flex items-center justify-between gap-sp-3',
    'ui-col': 'flex flex-col gap-sp-3',
    // 分割线
    'ui-divider': 'h-1px bg-line-soft w-full',
    // 状态徽标
    'ui-badge-ok': 'inline-flex items-center text-xs text-ok bg-ok/10 rounded-panel px-sp-2 py-sp-1',
    'ui-badge-bad': 'inline-flex items-center text-xs text-bad bg-bad/10 rounded-panel px-sp-2 py-sp-1',
    'ui-badge-warn': 'inline-flex items-center text-xs text-warn bg-warn/10 rounded-panel px-sp-2 py-sp-1',
    // 小标签（不带状态语义，仅做容器）
    'ui-chip': 'inline-flex items-center gap-sp-1 px-sp-2 py-2px rounded-ctl-sm text-sm text-ink-2 bg-field',
  },
  // 只扫描 src 下的 vue/ts，避免把 node_modules 或构建产物纳入
  content: {
    pipeline: {
      include: [/\.(vue|ts|js)($|\?)/],
      exclude: [/node_modules/, /dist/],
    },
  },
});
