/**
 * v0.9.6 身份归集：deviceId 线索提取与防误判纯函数。
 *
 * 背景：客户端（com.boeyu.honor.launcher）在 header / query / form / JSON body 里
 * 携带 boeyu_device_id / boeyu_share_device_id / device_id / DEVICE_KEY 等字段，
 * 其中 16 位十六进制值（md5(hw).slice(8,24)）是 boeyu_device_id，不是真人账号。
 *
 * 铁律：
 * - 纯函数、无 IO、不 throw；
 * - 32 位 hex（uid）、FZ 账号、中文姓名一律不当成 deviceId（防误伤）；
 * - DEVICE_KEY / device_key 的 RSA 密文由 identity-sanitize 的启发式丢弃，
 *   只有短 hex / 短明文设备号才会被归一为 deviceId 线索。
 */

import { isEncryptedBlob, sanitizeIdentityValue } from '../common/identity-sanitize';
import {
  BOEYU_DEVICE_FIELD_KEYS,
  BOEYU_FZ_ACCOUNT_RE,
  BOEYU_LONG_UID_RE,
  BOEYU_SHORT_DEVICE_ID_RE,
} from '../plugins/boeyu/boeyu.fields';

/** 16 位十六进制 = boeyu_device_id（大小写不敏感） */
export const SHORT_DEVICE_ID_RE = BOEYU_SHORT_DEVICE_ID_RE;
/** 32 位十六进制 = 真实 uid，禁止归入 deviceId */
export const LONG_UID_RE = BOEYU_LONG_UID_RE;
/** FZ 开头账号（FZ4779118240） */
export const FZ_ACCOUNT_RE = BOEYU_FZ_ACCOUNT_RE;
/** 中文姓名（2~20 字，允许中间点） */
export const CHINESE_NAME_RE = /^[\u4e00-\u9fa5·]{2,20}$/;

/** 设备号字段白名单（v0.11.1：字段名来自 plugins/boeyu/boeyu.fields） */
const DEVICE_ID_FIELD_KEYS: ReadonlySet<string> = new Set(BOEYU_DEVICE_FIELD_KEYS);

/** 明文设备号字符白名单（避免把整段 JSON / token 当设备号） */
const PLAIN_DEVICE_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

export interface DeviceIdHintContext {
  headers?: Record<string, unknown> | null;
  query?: Record<string, unknown> | string | null;
  body?: unknown;
  rawBodyText?: string | null;
}

/** 去空白 + 空串归 null */
function clean(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

/** 字段名归一：小写 + 去空格/下划线/连字符 */
function normalizeKey(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '');
}

/** 是否 16 位 hex 设备号 */
export function isShortDeviceId(value: unknown): boolean {
  const v = clean(value);
  return v !== null && SHORT_DEVICE_ID_RE.test(v);
}

/** 是否 32 位 hex 真实 uid（反查/归集时必须保留） */
export function isLongUid(value: unknown): boolean {
  const v = clean(value);
  return v !== null && LONG_UID_RE.test(v);
}

/** 是否真人身份文本（uid / FZ 账号 / 中文姓名） */
export function isHumanIdentity(value: unknown): boolean {
  const v = clean(value);
  if (!v) return false;
  return isLongUid(v) || FZ_ACCOUNT_RE.test(v) || CHINESE_NAME_RE.test(v);
}

/**
 * 归一设备号线索：
 * - 16 位 hex 统一转大写（反查、加密 token、SQL 条件同口径）；
 * - RSA 密文 / 超长 base64 直接丢弃；
 * - 其他短明文设备号原样保留。
 */
export function normalizeDeviceId(value: unknown): string | null {
  const v = clean(value);
  if (!v) return null;
  if (isEncryptedBlob(v) || !PLAIN_DEVICE_ID_RE.test(v)) return null;
  return isShortDeviceId(v) ? v.toUpperCase() : v;
}

/** 从候选列表里取第一个 16 位 hex 设备号（先归一再判定） */
export function pickShortDeviceId(values: readonly unknown[]): string | null {
  for (const value of values ?? []) {
    const normalized = normalizeDeviceId(value);
    if (normalized && isShortDeviceId(normalized)) return normalized;
  }
  return null;
}

/**
 * 设备线索不得充当 accountKey：16 位 hex 与加密串一律返回 null，
 * 其余值沿用 identity-sanitize 的清洗口径。
 */
export function accountKeyFromDeviceClue(value: unknown): string | null {
  const cleaned = sanitizeIdentityValue(value);
  if (!cleaned || isShortDeviceId(cleaned)) return null;
  return cleaned;
}

/** 字段名是否属于设备号线索白名单 */
export function isDeviceIdHintKey(rawKey: unknown): boolean {
  return DEVICE_ID_FIELD_KEYS.has(normalizeKey(String(rawKey ?? '')));
}

/** 从任意对象（header/query/JSON body）收集线索值 */
function collectFromRecord(
  source: Record<string, unknown>,
  out: string[],
  seen: Set<string>,
  depth: number,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (isDeviceIdHintKey(key)) {
      pushValue(out, seen, value);
      continue;
    }
    if (depth < 2 && value && typeof value === 'object' && !Array.isArray(value)) {
      collectFromRecord(value as Record<string, unknown>, out, seen, depth + 1);
    }
  }
}

function pushValue(out: string[], seen: Set<string>, value: unknown): void {
  const candidates = Array.isArray(value) ? value : [value];
  for (const candidate of candidates) {
    const normalized = normalizeDeviceId(candidate);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
}

/** query 既可能是对象（express 已解析）也可能是原始查询串 */
function collectFromQuery(query: DeviceIdHintContext['query'], out: string[], seen: Set<string>): void {
  if (!query) return;
  if (typeof query === 'string') {
    try {
      const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
      for (const [key, value] of params.entries()) {
        if (isDeviceIdHintKey(key)) pushValue(out, seen, value);
      }
    } catch {
      // 畸形查询串忽略，不影响转发
    }
    return;
  }
  collectFromRecord(query, out, seen, 0);
}

/**
 * 从 header / query / body（JSON 两层 + form-urlencoded）提取全部设备号线索。
 * 任何解析异常都吞掉，返回已收集部分。
 */
export function extractDeviceIdHints(ctx: DeviceIdHintContext): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  try {
    if (ctx.headers) collectFromRecord(ctx.headers, out, seen, 0);
    collectFromQuery(ctx.query ?? null, out, seen);
    // express json() 解析后的对象（rawBodyText 缺省时也要能识别）
    if (ctx.body && typeof ctx.body === 'object' && !Buffer.isBuffer(ctx.body) && !Array.isArray(ctx.body)) {
      collectFromRecord(ctx.body as Record<string, unknown>, out, seen, 0);
    }

    let text = clean(ctx.rawBodyText);
    if (!text) {
      if (Buffer.isBuffer(ctx.body)) text = ctx.body.toString('utf8');
      else if (typeof ctx.body === 'string') text = ctx.body;
    }
    if (!text) return out;

    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        collectFromRecord(parsed as Record<string, unknown>, out, seen, 0);
      }
      return out;
    }
    const params = new URLSearchParams(trimmed);
    for (const [key, value] of params.entries()) {
      if (isDeviceIdHintKey(key)) pushValue(out, seen, value);
    }
  } catch {
    // 畸形 body / 非 JSON：返回已收集部分
  }
  return out;
}
