import { applyObjectPatch } from '../json-patch';
import { safeRegExp } from './regex-guard';
import { resolveTemplate } from './variables';
import type { HeaderRewriteConfig, RewriteContext } from './types';

/**
 * 头改写：三种模式 + 通用删除。
 *
 * 保护名单里的头不允许被覆写或删除；content-length 恒由代理按最终 body 重算，
 * 因此这里也一律保持原样。头名大小写不敏感，输出统一小写。
 */

const PROTECTED_REQUEST_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding']);
const PROTECTED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'transfer-encoding',
  'connection',
  'content-length',
]);

function protectedSet(direction: 'req' | 'res'): Set<string> {
  return direction === 'req' ? PROTECTED_REQUEST_HEADERS : PROTECTED_RESPONSE_HEADERS;
}

/** 该头是否在保护名单（steps 也复用此判定） */
export function isProtectedHeader(direction: 'req' | 'res', name: string): boolean {
  return protectedSet(direction).has(String(name ?? '').toLowerCase());
}

/** 大小写不敏感找 key */
function findKey(headers: Record<string, string>, name: string): string | null {
  if (typeof name !== 'string' || name === '') return null;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

/** 复制时跳过原型链危险键 */
function cloneHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') continue;
    if (typeof value !== 'string') continue;
    out[lower] = value;
  }
  return out;
}

/** 模板化 patch 中的字符串值 */
function resolvePatchValues(patch: Record<string, unknown>, ctx: RewriteContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (typeof value === 'string') out[key] = resolveTemplate(value, ctx);
    else out[key] = value;
  }
  return out;
}

/** 整体替换头集合；保护名单保留原值 */
function applyFull(
  current: Record<string, string>,
  full: Record<string, string>,
  ctx: RewriteContext,
  direction: 'req' | 'res',
): Record<string, string> {
  const preserve: Record<string, string> = {};
  for (const key of protectedSet(direction)) {
    const existing = findKey(current, key);
    if (existing) preserve[key] = current[existing];
  }
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(full ?? {})) {
    const lower = key.toLowerCase();
    if (protectedSet(direction).has(lower)) continue;
    next[lower] = resolveTemplate(typeof value === 'string' ? value : String(value ?? ''), ctx);
  }
  return { ...next, ...preserve };
}

/** 对目标头值做 JSON 点路径覆写；解析失败跳过 */
function applyJsonPath(
  current: Record<string, string>,
  cfg: HeaderRewriteConfig,
  ctx: RewriteContext,
): Record<string, string> {
  const key = findKey(current, cfg.target ?? '');
  if (!key) return current;
  let parsed: unknown;
  try {
    parsed = JSON.parse(current[key]);
  } catch {
    return current;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return current;
  const patch = resolvePatchValues(cfg.jsonPath ?? {}, ctx);
  const next = { ...current };
  if (applyObjectPatch(parsed, patch)) {
    try {
      next[key] = JSON.stringify(parsed);
    } catch {
      /* 循环引用等异常跳过 */
    }
  }
  return next;
}

/** 对目标头值做正则替换；正则不合法直接跳过 */
function applyRegex(
  current: Record<string, string>,
  cfg: HeaderRewriteConfig,
  ctx: RewriteContext,
): Record<string, string> {
  const key = findKey(current, cfg.target ?? '');
  if (!key) return current;
  const pattern = resolveTemplate(cfg.regex?.pattern ?? '', ctx);
  const flags = typeof cfg.regex?.flags === 'string' ? cfg.regex.flags : '';
  const re = safeRegExp(pattern, flags);
  if (!re) return current;
  const replacement = resolveTemplate(cfg.regex?.replacement ?? '', ctx);
  const next = { ...current };
  next[key] = current[key].replace(re, replacement);
  return next;
}

/**
 * 按配置改写头集合；任何异常都吞掉并返回原集合，绝不打断转发。
 *
 * @param headers   输入头（不会被原地修改）
 * @param cfg       改写配置
 * @param ctx       变量解析上下文
 * @param direction req / res
 */
export function applyHeaderRewrite(
  headers: Record<string, string>,
  cfg: HeaderRewriteConfig | null | undefined,
  ctx: RewriteContext,
  direction: 'req' | 'res',
): Record<string, string> {
  try {
    let out = cloneHeaders(headers);
    if (!cfg || typeof cfg !== 'object') return out;

    switch (cfg.mode) {
      case 'FULL':
        out = applyFull(out, cfg.full ?? {}, ctx, direction);
        break;
      case 'JSON_PATH':
        out = applyJsonPath(out, cfg, ctx);
        break;
      case 'REGEX':
        out = applyRegex(out, cfg, ctx);
        break;
      default:
        break;
    }

    const protect = protectedSet(direction);
    for (const name of cfg.remove ?? []) {
      const key = findKey(out, String(name));
      if (!key || protect.has(key.toLowerCase())) continue;
      delete out[key];
    }
    return out;
  } catch {
    return cloneHeaders(headers);
  }
}
