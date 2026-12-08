/**
 * 入库脱敏。原文只在内存中用于转发，任何持久化路径都必须先过这里。
 *
 * v0.7.6（审计 M-5）增强：
 * 1. 精确匹配集合扩容（passwd/pwd/secret/api_key/refresh_token 等常见变体）；
 * 2. 键名正则兜底：pass/pwd/secret/token/credential/auth/cookie/session/key 等词根
 *    （带词边界，不误伤 design/keyboard/author）；
 * 3. 值形态兜底：JWT（eyJ…三段式）无论字段名一律打码。
 */
const SENSITIVE = new Set([
  'password',
  'passwd',
  'pwd',
  'pass',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'user_token',
  'auth_token',
  'device_key',
  'devicekey',
  'device-keys',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'sessionid',
  'session_id',
  'phpsessid',
  'jsessionid',
  'secret',
  'client_secret',
  'secret_key',
  'secretkey',
  'api_key',
  'apikey',
  'api-key',
  'access_key',
  'accesskey',
  'signkey',
  'sign_key',
  'private_key',
  'credentials',
]);

/** 词根级兜底匹配：token/pass/secret/key/auth/session/credential/cookie/sign（词边界） */
const SENSITIVE_KEY_RE =
  /(?:^|[^a-z0-9])(pass(?:word)?|pwd|secret|token|credential|auth|cookie|session|sign|key|apikey)(?:[^a-z0-9]|$)/i;

/** JWT 形态（三段 base64url） */
const JWT_VALUE_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

export const MASK = '***';

function isSensitiveKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE.has(lower) || SENSITIVE_KEY_RE.test(lower);
}

export function isSensitiveKey(key: string): boolean {
  return isSensitiveKeyName(key);
}

export function redactValue(key: string, value: unknown): unknown {
  if (isSensitiveKeyName(key)) return MASK;
  // 值形态兜底：JWT 无论字段名一律打码
  if (typeof value === 'string' && JWT_VALUE_RE.test(value)) return MASK;
  return value;
}

/** 深拷贝并脱敏对象（数组 / 嵌套对象都处理） */
export function redactObject<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((v) => redactObject(v)) as unknown as T;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (isSensitiveKeyName(k)) out[k] = MASK;
      else if (typeof v === 'string' && JWT_VALUE_RE.test(v)) out[k] = MASK;
      else if (v && typeof v === 'object') out[k] = redactObject(v);
      else out[k] = v;
    }
    return out as T;
  }
  return input;
}

export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = isSensitiveKey(k) ? MASK : v;
  }
  return out;
}

/** application/x-www-form-urlencoded 文本脱敏 */
export function redactForm(text: string): string {
  const params = new URLSearchParams(text);
  let changed = false;
  for (const key of Array.from(params.keys())) {
    if (isSensitiveKey(key)) {
      params.set(key, MASK);
      changed = true;
    }
  }
  return changed ? params.toString() : text;
}

/** JSON 文本脱敏（解析失败则原样返回，交由调用方标记） */
export function redactJsonText(text: string): string {
  try {
    const obj = JSON.parse(text) as unknown;
    return JSON.stringify(redactObject(obj));
  } catch {
    return text;
  }
}

/**
 * 按 content-type 选择脱敏策略：
 * - json     → 解析后深脱敏
 * - 表单      → 逐字段替换
 * - 其他文本  → 原样保留（未知字段原样透传是硬性约束）
 */
export function redactBody(contentType: string, text: string): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('json')) return redactJsonText(text);
  if (ct.includes('x-www-form-urlencoded')) return redactForm(text);
  return text;
}
