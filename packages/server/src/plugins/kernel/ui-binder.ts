import type { UiField } from './types';

/**
 * v0.11.4 UI binder。
 *
 * 目标：插件配置表单不再由前端为每个插件写死，而是插件自己声明字段，
 * 前端按 type 统一渲染（boolean→开关、number→数字框、select→下拉、string→输入框）。
 *
 * 这里提供一组构造器，保证字段结构稳定、默认值不丢；`bindUi()` 负责
 * 兜底（key 去重、label 回退、select 选项校验），避免插件作者手写 JSON 出错。
 */

type FieldBase = Omit<UiField, 'type'>;

export const ui = {
  toggle(key: string, label: string, def: boolean, hint?: string): UiField {
    return { key, label, type: 'boolean', default: def, hint };
  },
  number(key: string, label: string, def: number, opts: { min?: number; max?: number; hint?: string } = {}): UiField {
    return { key, label, type: 'number', default: def, min: opts.min, max: opts.max, hint: opts.hint };
  },
  text(key: string, label: string, def: string, hint?: string): UiField {
    return { key, label, type: 'string', default: def, hint };
  },
  select(
    key: string,
    label: string,
    def: string | number,
    options: Array<{ value: string | number; label: string }>,
    hint?: string,
  ): UiField {
    return { key, label, type: 'select', default: def, options, hint };
  },
  /** 只读展示项（例如版本 / 能力说明），不参与保存 */
  readonly(key: string, label: string, value: string): UiField {
    const field: FieldBase & { type: 'string'; default: unknown; hint?: string } = {
      key,
      label,
      type: 'string',
      default: value,
      hint: '只读',
    };
    return field as UiField;
  },
};

/**
 * 规范化字段表：
 * - key 去重（后者覆盖前者，避免同名控件互相覆盖）；
 * - select 无选项时降级为 string（否则前端渲染空下拉，用户无法输入）；
 * - number 的 min/max 若颠倒则交换。
 */
export function bindUi(fields: readonly UiField[]): UiField[] {
  const out = new Map<string, UiField>();
  for (const field of fields) {
    if (!field || typeof field.key !== 'string' || !field.key.trim()) continue;
    let next: UiField = { ...field, key: field.key.trim(), label: field.label || field.key };
    if (next.type === 'select' && (!next.options || next.options.length === 0)) {
      next = { ...next, type: 'string', options: undefined };
    }
    if (next.type === 'number' && typeof next.min === 'number' && typeof next.max === 'number' && next.min > next.max) {
      next = { ...next, min: next.max, max: next.min };
    }
    out.set(next.key, next);
  }
  return Array.from(out.values());
}

/** 按字段表补齐默认配置（缺失键补默认值，未知键原样保留） */
export function withDefaults(
  fields: readonly UiField[],
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const field of fields) {
    if (out[field.key] === undefined && field.default !== undefined) out[field.key] = field.default;
  }
  return out;
}
