/**
 * SQLite 连接器没有 Json 原生类型，所有 JSON 字段以 TEXT 落库。
 * 这里统一收口序列化/反序列化，避免各调用点各自 JSON.parse 出现半成品数据。
 */

/** 任意值 → JSON 文本；传入字符串时原样返回（调用方可能已序列化） */
export function toJsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '{}';
  return JSON.stringify(value);
}

/** JSON 文本 → 对象；解析失败返回兜底值，绝不抛错打断转发链路 */
export function fromJsonText<T>(text: string | null | undefined, fallback: T): T {
  if (!text || text.trim() === '') return fallback;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

/** 危险键：任何从外部 JSON 进入普通对象的字段都要先过滤，避免原型污染 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeKey(key: string): boolean {
  return !UNSAFE_KEYS.has(key.toLowerCase());
}

/** JSON 文本 → 纯字符串数组；非数组 / 非字符串元素被丢弃，绝不抛错 */
export function parseStringArray(raw: string | null | undefined): string[] {
  const parsed = fromJsonText<unknown>(raw, null);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** JSON 文本 → 字符串映射；非对象 / 非字符串值被丢弃，危险键被跳过 */
export function parseStringMap(raw: string | null | undefined): Record<string, string> {
  const parsed = fromJsonText<unknown>(raw, null);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isSafeKey(key) || typeof value !== 'string') continue;
    out[key] = value;
  }
  return out;
}
