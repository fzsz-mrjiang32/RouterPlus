/**
 * ElMessage / ElMessageBox 兼容层的纯逻辑（无 DOM 依赖，可单测）。
 *
 * 这里放的是「映射决策」：Element Plus 的选项 → Naive UI 的等价语义。
 * 与 feedback.ts（依赖 createDiscreteApi / NInput，需要浏览器）分离，
 * 使得最容易出错的映射规则可以在 node 环境用 vitest 验证。
 */

export type MessageKind = 'success' | 'error' | 'warning' | 'info';

export type MessageOptions = { duration?: number; showClose?: boolean; grouping?: boolean };

export type MessageBoxType = 'warning' | 'error' | 'info' | 'success';

export interface ConfirmOptions {
  type?: MessageBoxType;
  confirmButtonText?: string;
  cancelButtonText?: string;
  distinguishCancelAndClose?: boolean;
  dangerouslyUseHTMLString?: boolean;
  customClass?: string;
}

export interface PromptOptions extends ConfirmOptions {
  inputValue?: string;
  inputPlaceholder?: string;
  inputPattern?: RegExp;
  inputErrorMessage?: string;
  inputType?: 'text' | 'textarea';
}

export interface PromptResult {
  value: string;
  action?: string;
}

/** 用户取消（点取消 / 关闭 / 遮罩）——语义对齐 Element Plus 的 reject */
export class MessageBoxCanceled extends Error {
  constructor() {
    super('message-box canceled');
    this.name = 'MessageBoxCanceled';
  }
}

/** Element Plus 消息选项 → Naive UI message 选项 */
export function toMessageOptions(options?: MessageOptions) {
  if (!options) return undefined;
  return {
    duration: options.duration,
    closable: options.showClose,
  };
}

/** Element Plus type → Naive UI dialog 方法名（默认 warning，对齐 ElMessageBox 默认） */
export function mapDialogType(type?: MessageBoxType): 'success' | 'error' | 'info' | 'warning' {
  switch (type) {
    case 'success':
      return 'success';
    case 'error':
      return 'error';
    case 'info':
      return 'info';
    case 'warning':
    default:
      return 'warning';
  }
}

/**
 * prompt 输入校验。规则：
 * - 有 inputPattern 时必须匹配，否则不通过；
 * - 无 pattern 时，空字符串是否允许交由调用方（Element Plus 默认允许空，除非有 pattern）。
 * 返回 true 表示可确认关闭，false 表示保持弹窗。
 */
export function matchesPromptPattern(value: string, pattern?: RegExp): boolean {
  if (!pattern) return true;
  // RegExp 可能带 g 标志，lastIndex 会污染连续 test，统一重置
  pattern.lastIndex = 0;
  return pattern.test(value);
}

/** inputType → Naive NInput 的 type 属性 */
export function mapInputType(inputType?: 'text' | 'textarea'): 'text' | 'textarea' {
  return inputType === 'textarea' ? 'textarea' : 'text';
}
