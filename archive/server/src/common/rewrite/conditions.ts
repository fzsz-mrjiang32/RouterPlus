import { Logger } from '@nestjs/common';
import { safeRegExp } from './regex-guard';
import { getByPath } from './variables';

/**
 * 规则条件 DSL：纯函数求值，零 eval / 零 new Function。
 *
 * 设计要点：
 * - 配置来自数据库 TEXT 字段，读取边界统一走 parseCondition（非法 JSON → null → 恒真）；
 * - 字段白名单硬编码，未知字段在写入期就会被 validateCondition 拒绝；
 * - 硬限制：节点数 64、嵌套 6 层、正则 200 字符、body 只扫前 8KB；
 * - 运行期任何异常都 fail-open 返回 true（配置写坏不能断流），只落一条 warn 日志。
 */

export type Cmp =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'in'
  | 'nin'
  | 'exists'
  | 'regex'
  | 'notRegex'
  | 'lenGt'
  | 'lenLt';

/** 叶子条件：field cmp value */
export interface CondPred {
  op: 'pred';
  field: string;
  cmp: Cmp;
  value?: unknown;
  /** 仅 regex / notRegex 使用，只允许 g/i/m/s */
  flags?: string;
}

/** 组合条件：and / or / not（not 只允许一个子节点） */
export interface CondGroup {
  op: 'and' | 'or' | 'not';
  children: CondNode[];
}

export type CondNode = CondPred | CondGroup;

/** 求值上下文：请求期用 status=0 / resBody=''，响应期填真实值 */
export interface CondSubject {
  status: number;
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
  resBody: string;
  reqBody: string;
  user: Record<string, unknown> | null;
  clientIp: string | null;
  vars: Record<string, string>;
  /** v2.0.0-b2 二期：请求协议（http | websocket），缺省按 http 处理 */
  protocol?: string;
}

/** 硬限制（validate 期检查，超限直接 ok:false） */
export const MAX_CONDITION_NODES = 64;
export const MAX_CONDITION_DEPTH = 6;
export const MAX_CONDITION_REGEX_LEN = 200;
/** body 只扫前 8192 字节，避免大响应拖垮转发路径 */
export const MAX_BODY_SCAN_BYTES = 8192;

const ALL_CMP: readonly Cmp[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'startsWith',
  'endsWith',
  'in',
  'nin',
  'exists',
  'regex',
  'notRegex',
  'lenGt',
  'lenLt',
];
const CMP_SET = new Set<string>(ALL_CMP);

/** 无需子路径的根字段 */
const PLAIN_ROOTS = new Set(['status', 'method', 'path', 'body', 'reqBody', 'clientIp', 'protocol']);
/** 必须带子路径的根字段 */
const DOTTED_ROOTS = new Set(['query', 'header', 'reqHeader', 'user', 'var']);
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FIELD_LEN = 128;

const logger = new Logger('RuleCondition');

/** 名字里是否含原型链危险片段 */
function hasForbiddenSegment(name: string): boolean {
  for (const seg of name.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  return false;
}

/**
 * 字段白名单：
 * status|method|path|query.<k>|header.<name>|reqHeader.<name>|body|user.<k>|clientIp|var.<k>
 * （另兼容 reqBody：请求体，便于做请求期断言，同样只扫前 8KB）
 */
export function isAllowedField(field: string): boolean {
  const text = typeof field === 'string' ? field.trim() : '';
  if (!text || text.length > MAX_FIELD_LEN) return false;
  const dot = text.indexOf('.');
  const root = dot < 0 ? text : text.slice(0, dot);
  const rest = dot < 0 ? '' : text.slice(dot + 1);
  if (PLAIN_ROOTS.has(root)) return dot < 0;
  if (!DOTTED_ROOTS.has(root)) return false;
  if (!rest) return false;
  if (hasForbiddenSegment(rest)) return false;
  // 子路径本身也不允许出现空白
  return !/\s/.test(rest);
}

/** 单个 pred 的静态校验 */
function validatePred(obj: Record<string, unknown>): string | null {
  const field = typeof obj.field === 'string' ? obj.field.trim() : '';
  if (!field) return 'pred.field 不能为空';
  if (!isAllowedField(field)) return `pred.field 不在白名单内：${field}`;

  const cmp = typeof obj.cmp === 'string' ? obj.cmp : '';
  if (!CMP_SET.has(cmp)) return `未知的 cmp：${cmp || '(空)'}`;

  const flags = obj.flags;
  if (flags !== undefined && flags !== null) {
    if (typeof flags !== 'string') return 'pred.flags 必须是字符串';
    if (!/^[gims]*$/.test(flags)) return 'pred.flags 只允许 g/i/m/s';
  }

  if (cmp === 'in' || cmp === 'nin') {
    if (!Array.isArray(obj.value)) return `${cmp} 的 value 必须是数组`;
    if (obj.value.length > 64) return `${cmp} 的 value 最多 64 项`;
  }
  if (cmp === 'regex' || cmp === 'notRegex') {
    if (typeof obj.value !== 'string' || obj.value === '') return `${cmp} 的 value 必须是非空字符串`;
    if (obj.value.length > MAX_CONDITION_REGEX_LEN) return `正则长度超过 ${MAX_CONDITION_REGEX_LEN}`;
    if (!safeRegExp(obj.value, typeof obj.flags === 'string' ? obj.flags : '')) return `${cmp} 的正则非法`;
  }
  if (cmp === 'lenGt' || cmp === 'lenLt') {
    if (typeof obj.value !== 'number' || !Number.isFinite(obj.value)) return `${cmp} 的 value 必须是数字`;
  }
  if (cmp === 'exists' && obj.value !== undefined && typeof obj.value !== 'boolean') {
    return 'exists 的 value 只允许布尔';
  }
  return null;
}

/** 递归校验：返回错误文本，合法则 null */
function validateNode(node: unknown, depth: number, counter: { nodes: number }): string | null {
  if (depth > MAX_CONDITION_DEPTH) return `条件嵌套超过 ${MAX_CONDITION_DEPTH} 层`;
  if (!node || typeof node !== 'object' || Array.isArray(node)) return '条件节点必须是对象';
  counter.nodes += 1;
  if (counter.nodes > MAX_CONDITION_NODES) return `条件节点数超过 ${MAX_CONDITION_NODES}`;

  const obj = node as Record<string, unknown>;
  const op = obj.op;
  if (op === 'pred') return validatePred(obj);
  if (op === 'and' || op === 'or' || op === 'not') {
    const children = obj.children;
    if (!Array.isArray(children) || children.length === 0) return `${op} 必须包含非空 children 数组`;
    if (op === 'not' && children.length !== 1) return 'not 只允许一个子节点';
    for (const child of children) {
      const err = validateNode(child, depth + 1, counter);
      if (err) return err;
    }
    return null;
  }
  return `未知的 op：${typeof op === 'string' ? op : '(空)'}`;
}

/** 写入期校验：配置存库前必须过这一关 */
export function validateCondition(raw: unknown): { ok: true; node: CondNode } | { ok: false; error: string } {
  const counter = { nodes: 0 };
  const err = validateNode(raw, 1, counter);
  if (err) return { ok: false, error: err };
  return { ok: true, node: raw as CondNode };
}

/**
 * 条件 AST 解析缓存。
 *
 * v0.11.8：同一个请求里 parseCondition 会被调用 3–4 次（请求期过滤、rewrite 候选过滤、
 * pickOverrideStatus、响应期再判），每次都是 JSON.parse + validateCondition。
 * 条件文本在请求之间稳定（规则改动会 invalidate），按文本记忆即可。
 *
 * 上限 500 条；缓存的是已通过校验的只读 AST，求值过程不修改节点。
 */
const COND_CACHE_MAX = 500;
const condCache = new Map<string, CondNode | null>();

/** 读取期解析：空 / 非法 JSON / 超限一律返回 null（= 恒真）。
 * 这里不抛错，保证代理链路不会被一条坏配置打断。 */
export function parseCondition(jsonText: string | null | undefined): CondNode | null {
  const text = typeof jsonText === 'string' ? jsonText.trim() : '';
  if (!text) return null;
  if (condCache.has(text)) return condCache.get(text) ?? null;

  let parsed: CondNode | null = null;
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    logger.warn('条件 JSON 解析失败，按恒真处理');
    if (condCache.size >= COND_CACHE_MAX) condCache.clear();
    condCache.set(text, null);
    return null;
  }
  const res = validateCondition(raw);
  if (!res.ok) {
    logger.warn(`条件配置非法，按恒真处理: ${res.error}`);
  } else {
    parsed = res.node;
  }
  if (condCache.size >= COND_CACHE_MAX) condCache.clear();
  condCache.set(text, parsed);
  return parsed;
}

/** 清空条件解析缓存（单测隔离用） */
export function clearConditionCache(): void {
  condCache.clear();
}

/** body 类字段只扫前 8KB（按字节切，避免多字节截断成半个字符） */
function clampBody(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  if (text.length <= MAX_BODY_SCAN_BYTES) return text;
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= MAX_BODY_SCAN_BYTES) return text;
  return buf.subarray(0, MAX_BODY_SCAN_BYTES).toString('utf8');
}

/** 大小写不敏感取头 */
function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers || !name) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** 按白名单字段取实际值 */
function readField(field: string, subj: CondSubject): unknown {
  const dot = field.indexOf('.');
  const root = dot < 0 ? field : field.slice(0, dot);
  const rest = dot < 0 ? '' : field.slice(dot + 1);
  switch (root) {
    case 'status':
      return subj.status;
    case 'method':
      return subj.method;
    case 'path':
      return subj.path;
    case 'body':
      return clampBody(subj.resBody ?? '');
    case 'reqBody':
      return clampBody(subj.reqBody ?? '');
    case 'clientIp':
      return subj.clientIp ?? '';
    case 'protocol':
      // v2.0.0-b2 二期：http | websocket（WS 升级期由 ws-rules 注入）
      return subj.protocol ?? 'http';
    case 'query':
      return subj.query ? subj.query[rest] : undefined;
    case 'header':
      return headerOf(subj.resHeaders, rest);
    case 'reqHeader':
      return headerOf(subj.reqHeaders, rest);
    case 'user':
      return subj.user ? getByPath(subj.user, rest) : undefined;
    case 'var':
      return subj.vars ? subj.vars[rest] : undefined;
    default:
      return undefined;
  }
}

/** 统一转文本（对象按 JSON 序列化，失败返回空串） */
function asText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** 是否存在（空串 / 空数组视为不存在） */
function isPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** 长度：字符串/数组按元素数，对象按键数 */
function lenOf(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.length;
  if (value === null || value === undefined) return 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length;
  return String(value).length;
}

/** 数值化（数字字符串也认，便于 status/query 比较） */
function numOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 相等：数组按"任一元素相等"，其余按文本比较（窄化到字符串即可，避免类型陷阱） */
function textEq(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(actual)) return actual.some((item) => textEq(item, expected));
  if (actual === undefined || actual === null) {
    return expected === undefined || expected === null || expected === '';
  }
  return asText(actual) === asText(expected);
}

/** 大小比较：都能转数字就按数字，否则按字符串字典序 */
function orderOf(actual: unknown, expected: unknown): number | null {
  const na = numOf(actual);
  const nb = numOf(expected);
  if (na !== null && nb !== null) return na === nb ? 0 : na < nb ? -1 : 1;
  const sa = asText(actual);
  const sb = asText(expected);
  if (!sa || !sb) return null;
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** 命中集合：数组字段按"任一元素在集合内"，其余按文本相等 */
function inSet(actual: unknown, expected: unknown): boolean {
  const list = Array.isArray(expected) ? expected : [];
  if (Array.isArray(actual)) return actual.some((item) => list.some((x) => textEq(item, x)));
  return list.some((x) => textEq(actual, x));
}

/** 单个 pred 求值 */
function evalPred(pred: CondPred, subj: CondSubject): boolean {
  const actual = readField(pred.field, subj);
  const expected = pred.value;
  switch (pred.cmp) {
    case 'eq':
      return textEq(actual, expected);
    case 'ne':
      return !textEq(actual, expected);
    case 'gt': {
      const c = orderOf(actual, expected);
      return c === 1;
    }
    case 'gte': {
      const c = orderOf(actual, expected);
      return c === 1 || c === 0;
    }
    case 'lt': {
      const c = orderOf(actual, expected);
      return c === -1;
    }
    case 'lte': {
      const c = orderOf(actual, expected);
      return c === -1 || c === 0;
    }
    case 'contains': {
      if (Array.isArray(actual)) return actual.some((item) => asText(item).includes(asText(expected)));
      const needle = asText(expected);
      if (needle === '') return false;
      return asText(actual).includes(needle);
    }
    case 'startsWith': {
      const prefix = asText(expected);
      if (prefix === '') return false;
      return asText(actual).startsWith(prefix);
    }
    case 'endsWith': {
      const suffix = asText(expected);
      if (suffix === '') return false;
      return asText(actual).endsWith(suffix);
    }
    case 'in':
      return inSet(actual, expected);
    case 'nin':
      return !inSet(actual, expected);
    case 'exists': {
      const present = isPresent(actual);
      return expected === false ? !present : present;
    }
    case 'regex': {
      const re = safeRegExp(asText(expected), pred.flags ?? '');
      if (!re) return false;
      re.lastIndex = 0;
      return re.test(asText(actual));
    }
    case 'notRegex': {
      const re = safeRegExp(asText(expected), pred.flags ?? '');
      if (!re) return false;
      re.lastIndex = 0;
      return !re.test(asText(actual));
    }
    case 'lenGt':
      return lenOf(actual) > Number(expected);
    case 'lenLt':
      return lenOf(actual) < Number(expected);
    default:
      return false;
  }
}

/** 递归求值；and/or 依赖 Array.every/some 的天然短路 */
function evalNode(node: CondNode, subj: CondSubject): boolean {
  if (!node || typeof node !== 'object') return true;
  if ((node as CondPred).op === 'pred') return evalPred(node as CondPred, subj);
  const group = node as CondGroup;
  const children = Array.isArray(group.children) ? group.children : [];
  if (children.length === 0) return true;
  if (group.op === 'not') return !evalNode(children[0], subj);
  if (group.op === 'or') return children.some((child) => evalNode(child, subj));
  if (group.op === 'and') return children.every((child) => evalNode(child, subj));
  return true;
}

/**
 * 条件求值。
 * @param node parseCondition 的结果；null 表示无条件 → 恒真
 * @param subj 求值上下文
 *
 * 任何运行期异常都 fail-open 返回 true，只记录 warn，绝不抛给代理链路。
 */
export function evalCondition(node: CondNode | null, subj: CondSubject): boolean {
  if (!node) return true;
  try {
    return evalNode(node, subj);
  } catch (e) {
    logger.warn(`条件求值异常，按放行处理: ${String(e)}`);
    return true;
  }
}

/** 节点是否引用了响应期字段（status / header.* / body） */
function stageIsResponse(node: CondNode): boolean {
  if (!node || typeof node !== 'object') return false;
  if ((node as CondPred).op === 'pred') {
    const field = String((node as CondPred).field ?? '');
    const root = field.split('.')[0];
    return root === 'status' || root === 'body' || root === 'header';
  }
  const children = (node as CondGroup).children;
  if (!Array.isArray(children)) return false;
  return children.some((child) => stageIsResponse(child));
}

/**
 * 条件需要在哪个阶段判定。
 * 含 status / body / header（响应头）→ response；其余（含空条件）→ request。
 */
export function conditionStage(node: CondNode | null): 'request' | 'response' {
  if (!node) return 'request';
  try {
    return stageIsResponse(node) ? 'response' : 'request';
  } catch {
    return 'request';
  }
}

/** 人读描述，用于日志与前端回显（截断到 512 字符） */
function describeNode(node: CondNode): string {
  if (!node || typeof node !== 'object') return 'always';
  if ((node as CondPred).op === 'pred') {
    const pred = node as CondPred;
    let valueText: string;
    try {
      valueText = JSON.stringify(pred.value ?? null) ?? 'null';
    } catch {
      valueText = '"<unserializable>"';
    }
    const flags = pred.flags ? ` flags=${pred.flags}` : '';
    return `${pred.field} ${pred.cmp} ${valueText}${flags}`;
  }
  const group = node as CondGroup;
  const children = Array.isArray(group.children) ? group.children : [];
  const parts = children.map((child) => describeNode(child));
  if (group.op === 'not') return `not(${parts[0] ?? 'true'})`;
  const joiner = group.op === 'or' ? ' or ' : ' and ';
  return `(${parts.join(joiner)})`;
}

export function describeCondition(node: CondNode | null): string {
  if (!node) return 'always';
  try {
    const text = describeNode(node);
    return text.length > 512 ? text.slice(0, 512) : text;
  } catch {
    return 'always';
  }
}
