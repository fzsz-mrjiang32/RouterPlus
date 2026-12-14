import { createDiscreteApi, darkTheme, NInput, type GlobalThemeOverrides } from 'naive-ui';
import { computed, h, ref } from 'vue';
import { buildNaiveDarkTheme, buildNaiveLightTheme } from './naive-theme';
import {
  mapDialogType,
  mapInputType,
  matchesPromptPattern,
  MessageBoxCanceled,
  toMessageOptions,
  type ConfirmOptions,
  type MessageOptions,
  type PromptOptions,
  type PromptResult,
} from './feedback-core';

/**
 * Element Plus → Naive UI 反馈组件兼容层（v2.0.0-b2 UI 重构）
 *
 * 目的：把全站 412 处 ElMessage / 68 处 ElMessageBox 调用切换到 Naive UI，
 * 但**调用方一行都不用改**——只需把 import 源从 'element-plus' 改成
 * '../ui/feedback'。本模块导出与 Element Plus 完全同名、同签名的
 * ElMessage / ElMessageBox，内部委托给 Naive UI 的离散 API。
 *
 * 之所以能"静态 import 即用"：Naive UI 提供 createDiscreteApi，可在组件树外
 * 创建 message/dialog 实例（无需 NMessageProvider 包裹）。这里用懒初始化：
 * 首次调用时才 create，确保浏览器 document 已就绪，也避免测试/SSR 环境无 DOM 时报错。
 *
 * 纯映射逻辑（选项转换 / 校验 / type 分派）在 feedback-core.ts，可单测。
 */

// 离散 API 的响应式主题：configProviderProps 接受 ref，改 ref 即可动态换主题，无需重建实例。
const discreteDark = ref(false);
const discreteAccent = ref('#2f5cf6');
const discreteConfig = computed(() => ({
  theme: discreteDark.value ? darkTheme : null,
  themeOverrides: (discreteDark.value
    ? buildNaiveDarkTheme
    : buildNaiveLightTheme)(discreteAccent.value) as GlobalThemeOverrides,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let api: ReturnType<typeof createDiscreteApi<'message' | 'dialog'>> | null = null;

function getApi() {
  if (!api) {
    api = createDiscreteApi(['message', 'dialog'], {
      configProviderProps: discreteConfig,
    });
  }
  return api;
}

/**
 * 由 App.vue 在主题模式 / 强调色变化时调用，让离散的 message/dialog
 * 与全局 Naive 控件、Element Plus 保持同一套主题。
 */
export function syncDiscreteTheme(dark: boolean, accentColor: string): void {
  discreteDark.value = dark;
  if (accentColor) discreteAccent.value = accentColor;
}

/** ElMessage：与 Element Plus 同签名，content 为字符串 */
export const ElMessage = {
  success(content: string, options?: MessageOptions) {
    return getApi().message.success(content, toMessageOptions(options));
  },
  error(content: string, options?: MessageOptions) {
    return getApi().message.error(content, toMessageOptions(options));
  },
  warning(content: string, options?: MessageOptions) {
    return getApi().message.warning(content, toMessageOptions(options));
  },
  info(content: string, options?: MessageOptions) {
    return getApi().message.info(content, toMessageOptions(options));
  },
};

/** 按 Element Plus type 取 Naive UI dialog 方法 */
function dialogFor(type?: ConfirmOptions['type']) {
  const d = getApi().dialog;
  const kind = mapDialogType(type);
  return d[kind];
}

/**
 * ElMessageBox：覆盖 confirm / prompt / alert 三种调用。
 * 全部返回 Promise，取消时 reject(MessageBoxCanceled)，与 Element Plus 一致，
 * 因此调用方现有的 `try { await ... } catch { return }` 模式无需改动。
 */
export const ElMessageBox = {
  /**
   * 确认框。message 支持 HTML（dangerouslyUseHTMLString）与纯文本。
   * 与 Element Plus 一致：确认 resolve，取消/关闭 reject。
   */
  confirm(message: string, title: string, options: ConfirmOptions = {}): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        ok ? resolve() : reject(new MessageBoxCanceled());
      };
      dialogFor(options.type)({
        title,
        content: options.dangerouslyUseHTMLString ? htmlContent(message) : message,
        positiveText: options.confirmButtonText ?? '确定',
        negativeText: options.cancelButtonText ?? '取消',
        class: options.customClass,
        onPositiveClick: () => settle(true),
        onNegativeClick: () => settle(false),
        onClose: () => settle(false),
      });
    });
  },

  /**
   * 输入框。resolve({ value })，支持 inputValue 初值、inputPlaceholder、
   * inputPattern 校验（不匹配时提示 inputErrorMessage 且保持弹窗不关闭）、
   * inputType=textarea。
   */
  prompt(message: string, title: string, options: PromptOptions = {}): Promise<PromptResult> {
    return new Promise<PromptResult>((resolve, reject) => {
      let settled = false;
      const inputValue = { value: options.inputValue ?? '' };

      const settleCancel = () => {
        if (settled) return;
        settled = true;
        reject(new MessageBoxCanceled());
      };

      dialogFor(options.type)({
        title,
        content: () =>
          h(NInput, {
            value: inputValue.value,
            type: mapInputType(options.inputType),
            placeholder: options.inputPlaceholder ?? '',
            autofocus: true,
            'onUpdate:value': (v: string) => {
              inputValue.value = v;
            },
          }),
        positiveText: options.confirmButtonText ?? '确定',
        negativeText: options.cancelButtonText ?? '取消',
        class: options.customClass,
        onNegativeClick: settleCancel,
        onClose: settleCancel,
        onPositiveClick: () => {
          const value = String(inputValue.value ?? '');
          if (!matchesPromptPattern(value, options.inputPattern)) {
            if (options.inputErrorMessage) {
              getApi().message.error(options.inputErrorMessage);
            }
            return false; // 保持弹窗打开
          }
          if (settled) return true;
          settled = true;
          resolve({ value });
          return true;
        },
      });
    });
  },

  /**
   * 提示框（仅一个确定按钮）。与 Element Plus 一致 resolve(void)。
   * dangerouslyUseHTMLString 时用 innerHTML 渲染（调用方已自行转义）。
   */
  alert(message: string, title: string, options: ConfirmOptions = {}): Promise<void> {
    return new Promise<void>((resolve) => {
      dialogFor(options.type ?? 'info')({
        title,
        content: options.dangerouslyUseHTMLString ? htmlContent(message) : message,
        positiveText: options.confirmButtonText ?? '确定',
        class: options.customClass,
        onPositiveClick: () => resolve(),
        onClose: () => resolve(),
      });
    });
  },
};

/** dangerouslyUseHTMLString：用原生 innerHTML 渲染（调用方已转义不可信内容） */
function htmlContent(html: string) {
  return () => h('div', { innerHTML: html });
}

export { MessageBoxCanceled } from './feedback-core';
