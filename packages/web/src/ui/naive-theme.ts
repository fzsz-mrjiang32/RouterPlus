import type { GlobalThemeOverrides } from 'naive-ui';

/**
 * Naive UI 主题覆盖 —— 与 style.css 的设计令牌保持一致。
 *
 * 关键：用户的强调色可在「设置 → 外观」里切换（蓝/紫/青/琥珀/玫瑰），
 * 深色模式与纯黑 OLED 也由 theme store 驱动。所以这里提供「动态生成」函数，
 * 让 Naive 控件（NConfigProvider）与离散 API（createDiscreteApi）都跟随同一个
 * --accent 令牌，避免「Element Plus 已是紫色、Naive 还是蓝色」的不一致。
 */

const SUCCESS_LIGHT = '#0f9d6b';
const SUCCESS_DARK = '#3ecf8e';
const WARNING_LIGHT = '#b45309';
const WARNING_DARK = '#e2a03f';
const ERROR_LIGHT = '#e0483f';
const ERROR_DARK = '#ff6a5e';

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

/**
 * 从用户当前 accent 生成浅色主题的 Naive 覆盖。
 * @param accentColor 主题 store 的 accentColor（#rrggbb）
 */
export function buildNaiveLightTheme(accentColor: string): GlobalThemeOverrides {
  return {
    common: {
      primaryColor: accentColor,
      primaryColorHover: mixWithWhite(accentColor, 0.18),
      primaryColorPressed: mixWithBlack(accentColor, 0.14),
      primaryColorSuppl: accentColor,
      successColor: SUCCESS_LIGHT,
      warningColor: WARNING_LIGHT,
      errorColor: ERROR_LIGHT,
      borderRadius: '11px',
      borderRadiusSmall: '8px',
      fontFamily: FONT,
      fontSize: '13px',
    },
  };
}

/** 深色主题覆盖（成功/警告/危险色用深色档，中性色走 Naive 内置 darkTheme） */
export function buildNaiveDarkTheme(accentColor: string): GlobalThemeOverrides {
  return {
    common: {
      primaryColor: accentColor,
      primaryColorHover: mixWithWhite(accentColor, 0.16),
      primaryColorPressed: mixWithWhite(accentColor, 0.06),
      primaryColorSuppl: accentColor,
      successColor: SUCCESS_DARK,
      warningColor: WARNING_DARK,
      errorColor: ERROR_DARK,
    },
  };
}

/** 把 #rrggbb 与白色按 weight 混合（用于生成 hover 色），失败时原样返回 */
function mixWithWhite(hex: string, weight: number): string {
  return mix(hex, 255, weight);
}

/** 把 #rrggbb 与黑色按 weight 混合（用于生成 pressed 色） */
function mixWithBlack(hex: string, weight: number): string {
  return mix(hex, 0, weight);
}

function mix(hex: string, target: number, weight: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const ch = (v: number) => Math.round(v + (target - v) * weight);
  return `#${[ch(r), ch(g), ch(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
