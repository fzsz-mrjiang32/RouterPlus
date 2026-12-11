import { ref } from 'vue';

/**
 * v1.0.1：控件尺寸档位（UI density）的前端运行态。
 *
 * 真值在服务端 `AppConfig.uiDensity`（设置-外观 可调）。前端只做两件事：
 * 1. 把档位写到 `<html data-density="...">`，由 style.css 的 `--ctl-h` 等令牌接管
 *    全站按钮 / 输入框 / 下拉 / 数字框的高度与圆角；
 * 2. 保持一份全局可读镜像，供设置页回显与其它组件按需判断。
 *
 * 为什么用 data 属性 + CSS 变量而不是给每个组件传 prop：
 * 控件高度是**全站视觉契约**，散落到几十个组件里必然再次漂移。集中在一处后，
 * 新增控件只要写 `height: var(--ctl-h)` 就自动跟着档位走。
 */

export const UI_DENSITIES = ['compact', 'cozy', 'large'] as const;
export type UiDensity = (typeof UI_DENSITIES)[number];

export const DEFAULT_UI_DENSITY: UiDensity = 'cozy';

/** 当前生效档位 */
export const uiDensity = ref<UiDensity>(DEFAULT_UI_DENSITY);

/** 非法值一律回退 cozy，保证脏数据不会把界面压成极端尺寸 */
export function normalizeUiDensity(raw: unknown): UiDensity {
  const value = String(raw ?? '').trim().toLowerCase();
  return (UI_DENSITIES as readonly string[]).includes(value) ? (value as UiDensity) : DEFAULT_UI_DENSITY;
}

/** 把档位写进 <html data-density>；SSR / 无 document 环境静默跳过 */
export function applyUiDensity(raw: unknown): void {
  const next = normalizeUiDensity(raw);
  uiDensity.value = next;
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-density', next);
}

/** 写入本地镜像 + 立即生效（设置页保存成功后调用） */
export function setUiDensity(raw: unknown): void {
  applyUiDensity(raw);
}
