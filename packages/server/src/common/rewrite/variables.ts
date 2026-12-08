import { randomUUID } from 'node:crypto';
import type { RewriteContext } from './types';

/**
 * 模板变量解析：白名单驱动，绝不使用 eval / new Function。
 *
 * 语法：{{root.path}}，允许字母/下划线开头，后续为字母数字、下划线、点、连字符。
 * 白名单根：clientIp / method / path / query / req.header.<name> / resp.header.<name>
 *          / resp.body.<dotpath> / user.<field> / now / uuid / local.<name>
 * 原型链关键字（__proto__ / constructor / prototype）一律丢弃。
 */

const TEMPLATE_RE = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;
const MAX_VALUE_CHARS = 8 * 1024;
const MAX_REPLACEMENTS = 64;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 值统一截断，防止模板把 8KB 以上的响应体塞进一个头 */
function clamp(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : typeof value === 'object' ? safeStringify(value) : String(value);
  return text.length > MAX_VALUE_CHARS ? text.slice(0, MAX_VALUE_CHARS) : text;
}

/** JSON.stringify 的保险版本：循环引用等异常一律返回空串 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** 名字中是否含原型链危险片段 */
function hasForbiddenSegment(name: string): boolean {
  for (const seg of name.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  return false;
}

/** 点路径安全读取：中途遇到非对象即返回 undefined；跳过危险键 */
export function getByPath(root: unknown, path: string): unknown {
  const parts = path.split('.').filter((p) => p.length > 0);
  if (parts.length === 0) return root;
  let cur: unknown = root;
  for (const part of parts) {
    if (FORBIDDEN_SEGMENTS.has(part.toLowerCase())) return undefined;
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = /^\d+$/.test(part) ? Number(part) : -1;
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
      continue;
    }
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** 大小写不敏感取头 */
function headerValue(headers: Record<string, string>, name: string): string {
  if (!name) return '';
  const lower = name.toLowerCase();
  if (FORBIDDEN_SEGMENTS.has(lower)) return '';
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return '';
}

/** 解析 query 根或 query.<name> */
function resolveQuery(ctx: RewriteContext, rest: string): string {
  const q = ctx.query;
  if (typeof q === 'string') {
    if (!rest) return q;
    try {
      const params = new URLSearchParams(q);
      return params.get(rest) ?? '';
    } catch {
      return '';
    }
  }
  if (!q || typeof q !== 'object') return '';
  if (!rest) return clamp(q);
  const value = getByPath(q, rest);
  return clamp(Array.isArray(value) ? value.join(',') : value);
}

/**
 * 解析单个变量名；未知变量、危险变量、解析失败均返回空串，永不抛错。
 */
export function resolveVar(name: string, ctx: RewriteContext): string {
  if (typeof name !== 'string' || name === '' || hasForbiddenSegment(name)) return '';
  try {
    if (name === 'clientIp') return clamp(ctx.clientIp);
    if (name === 'method') return clamp(ctx.method);
    if (name === 'path') return clamp(ctx.path);
    if (name === 'now') return new Date().toISOString();
    if (name === 'uuid') return randomUUID();

    if (name === 'query' || name.startsWith('query.')) {
      return resolveQuery(ctx, name.startsWith('query.') ? name.slice('query.'.length) : '');
    }
    if (name === 'req.header' || name.startsWith('req.header.')) {
      return headerValue(ctx.reqHeaders ?? {}, name.startsWith('req.header.') ? name.slice('req.header.'.length) : '');
    }
    if (name === 'resp.header' || name.startsWith('resp.header.')) {
      return headerValue(ctx.resHeaders ?? {}, name.startsWith('resp.header.') ? name.slice('resp.header.'.length) : '');
    }
    if (name === 'resp.body') return clamp(ctx.resBody);
    if (name.startsWith('resp.body.')) {
      const raw = fromJson(ctx.resBody);
      return clamp(getByPath(raw, name.slice('resp.body.'.length)));
    }
    if (name === 'user') return clamp(ctx.user);
    if (name.startsWith('user.')) {
      return clamp(getByPath(ctx.user, name.slice('user.'.length)));
    }
    if (name === 'local') return clamp(ctx.vars);
    if (name.startsWith('local.')) {
      return clamp(getByPath(ctx.vars, name.slice('local.'.length)));
    }
    return '';
  } catch {
    return '';
  }
}

/** 响应体 JSON 解析；非 JSON 返回 null */
function fromJson(text: string): unknown {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * 替换模板中所有已知变量。
 * - 单值 ≤ 8KB（见 clamp）
 * - 替换次数 ≤ 64，超限后保留剩余原文，绝不无限展开
 * - 未知变量替换为空串
 */
export function resolveTemplate(tpl: string, ctx: RewriteContext): string {
  if (typeof tpl !== 'string' || tpl === '') return '';
  const re = new RegExp(TEMPLATE_RE.source, TEMPLATE_RE.flags);
  let out = '';
  let cursor = 0;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tpl)) !== null) {
    if (count >= MAX_REPLACEMENTS) break;
    out += tpl.slice(cursor, match.index);
    out += resolveVar(match[1], ctx);
    cursor = match.index + match[0].length;
    count += 1;
  }
  if (count >= MAX_REPLACEMENTS) {
    return out + tpl.slice(cursor);
  }
  return out + tpl.slice(cursor);
}
