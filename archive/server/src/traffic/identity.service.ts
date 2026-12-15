import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeviceKeyField, isEncryptedBlob, sanitizeIdentityValue, sanitizeTokenValue } from '../common/identity-sanitize';

/**
 * 一次请求关联到的用户身份。
 * 来源：登录成功的响应体，或策略下发（getUserStrategy）响应体里的用户名。
 *
 * 注意：deviceKey 是主线索（客户端后续请求带的是 device_key），
 * tokenHash 只是兜底线索——用户名由登录响应绑定，而不是由 token 反查。
 */
export interface Identity {
  userName: string | null;
  accountKey: string | null;
  deviceKey: string | null;
  /** 最后一次命中时间（毫秒时间戳），用于 TTL 判定 */
  lastSeenAt: number;
  /** v0.9.6：16 位 hex 设备号线索（待反查真人，绝不当 accountKey） */
  deviceIdHint?: string | null;
}

export interface RememberInput {
  deviceKey?: string | null;
  token?: string | null;
  userName?: string | null;
  accountKey?: string | null;
}

export interface ResolveInput {
  deviceKey?: string | null;
  tokenHash?: string | null;
  /** v0.11.3：请求直接带 uid / userId 时用 accountKey 反查已建档身份 */
  accountKey?: string | null;
}

/** 请求的最小形状：headers / query / body 都可能来自 express 的不同解析阶段 */
export interface IdentityRequestLike {
  headers: Record<string, unknown>;
  query?: unknown;
  body?: unknown;
  rawBodyText?: string;
}

/** 身份映射存活时间：12 小时（按最后一次命中计算，即空闲 12h 后淘汰） */
const TTL_MS = 12 * 3600 * 1000;
/** 容量上限：超过后按插入顺序淘汰最旧的一批 */
const MAX_ENTRIES = 2000;
const PRUNE_BATCH = 200;

const TOKEN_HEADERS = ['token', 'x-token', 'x-access-token'] as const;
const DEVICE_HEADERS = ['device-key', 'x-device-key', 'devicekey'] as const;
/** 用户 ID 头/字段名：博喻客户端在部分接口只带 uid，不带用户名 */
const USER_KEY_HEADERS = ['uid', 'x-uid', 'user-id', 'x-user-id'] as const;
const USER_KEY_NAMES = ['uid', 'userId', 'user_id', 'accountId', 'account_id'] as const;

/**
 * 设备 / token → 用户身份的内存映射。
 *
 * 不落库、不保存明文 token：token 线索一律用 sha256 前 16 位十六进制，
 * 即使日志或页面泄漏也无法反推原始凭证。deviceKey 本身不是凭证（客户端自带），
 * 但同样只做内存映射，不在这里落库。
 */
@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);
  /** key = deviceKey */
  private readonly byDevice = new Map<string, Identity>();
  /** key = tokenHash */
  private readonly byToken = new Map<string, Identity>();
  /**
   * v0.11.3：key = accountKey（uid）。
   * 博喻大量业务接口（日志上报 / 锁屏轮询 / 状态查询）只带 uid，不带 device_key / token。
   * 过去只有 byDevice / byToken 两个索引，这类请求拿不到已建档真人，流量落到裸设备号。
   * 登录建档（remember）时把 uid 一并索引进来，走 uid 的请求就能反查到真人。
   */
  private readonly byAccount = new Map<string, Identity>();

  /** token 只做 sha256 前 16 位十六进制，不保存明文 */
  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex').slice(0, 16);
  }

  /**
   * 记录身份（登录成功 / 策略下发时调用）。
   * 同时写入 byDevice 与 byToken 两个 Map：deviceKey 是主键，tokenHash 作兜底。
   */
  remember(input: RememberInput): void {
    const deviceKey = clean(input.deviceKey);
    const token = clean(input.token);
    if (!deviceKey && !token) return;

    this.prune();

    const tokenHash = token ? this.hashToken(token) : null;
    const incomingAccount = clean(input.accountKey);
    const seed =
      (deviceKey ? this.byDevice.get(deviceKey) : undefined) ??
      (tokenHash ? this.byToken.get(tokenHash) : undefined) ??
      (incomingAccount ? this.byAccount.get(incomingAccount) : undefined) ??
      null;

    // F12.1：userName / accountKey 落映射前先清洗——
    // RSA 加密 deviceKey 长串一律丢弃（保留 seed 里的已知值），绝不污染身份展示。
    const merged: Identity = {
      userName: sanitizeIdentityValue(input.userName) ?? seed?.userName ?? null,
      accountKey: sanitizeIdentityValue(input.accountKey) ?? seed?.accountKey ?? null,
      deviceKey: deviceKey ?? seed?.deviceKey ?? null,
      lastSeenAt: Date.now(),
    };

    if (merged.deviceKey) this.byDevice.set(merged.deviceKey, merged);
    if (tokenHash) this.byToken.set(tokenHash, merged);
    // v0.11.3：uid → 真人索引。只有 32 位 hex 之类的真实 uid 才值得索引，
    // 16 位短设备号由调用方（boeyu.identity）在 before 已经过滤，这里只做一次性清洗兜底。
    if (merged.accountKey && !isShortAccount(merged.accountKey)) this.byAccount.set(merged.accountKey, merged);

    this.logger.debug(
      `记住身份 device=${merged.deviceKey ?? '-'} token=${tokenHash ?? '-'} account=${merged.accountKey ?? '-'} -> ${merged.userName ?? '-'}`,
    );
  }

  /**
   * deviceKey 命中优先，其次 tokenHash，最后 accountKey（uid）；过期视为未命中。
   * v0.11.3：新增 accountKey 一路——只带 uid 的业务请求（日志上报、锁屏轮询等）
   * 靠它命中登录时建档的真人身份，避免流量落到裸设备号。
   */
  resolve(input: ResolveInput): Identity | null {
    const deviceKey = clean(input.deviceKey);
    if (deviceKey) {
      const hit = this.fresh(deviceKey, this.byDevice.get(deviceKey), this.byDevice, this.byToken, this.byAccount);
      if (hit) return hit;
    }
    const tokenHash = clean(input.tokenHash);
    if (tokenHash) {
      const hit = this.fresh(tokenHash, this.byToken.get(tokenHash), this.byToken, this.byDevice, this.byAccount);
      if (hit) return hit;
    }
    const accountKey = clean(input.accountKey);
    if (accountKey && !isShortAccount(accountKey)) {
      return this.fresh(accountKey, this.byAccount.get(accountKey), this.byAccount, this.byDevice, this.byToken);
    }
    return null;
  }

  /** 维护当前条目数，仅用于排障 */
  get size(): number {
    return this.byDevice.size + this.byToken.size + this.byAccount.size;
  }

  /**
   * 从请求里提取 token。
   * 优先级：authorization(去 Bearer) → token 头 → x-token 头 → x-access-token 头
   *        → query.token → 请求体（form-urlencoded 的 token=xxx 或 JSON 的 token 字段）
   *
   * F12.1：返回前过一遍加密串清洗（严格口径：>96 纯 base64 丢弃；
   * JWT 带 . / - / _ 不受影响）——RSA 加密 deviceKey 串不允许冒充 token。
   */
  extractToken(req: IdentityRequestLike): string | null {
    return sanitizeTokenValue(this.extractTokenRaw(req));
  }

  private extractTokenRaw(req: IdentityRequestLike): string | null {
    const headers = normalizeHeaders(req.headers);

    // 1. authorization: Bearer xxx
    const auth = headerValue(headers, 'authorization');
    if (auth) {
      const stripped = auth.replace(/^bearer\s+/i, '').trim();
      if (stripped) return stripped;
    }

    // 2~4. 专用 token 头
    for (const name of TOKEN_HEADERS) {
      const v = headerValue(headers, name);
      if (v) return v;
    }

    // 5. query string
    const fromQuery = tokenFromQuery(req.query);
    if (fromQuery) return fromQuery;

    // 6. 请求体
    const text = bodyText(req.body, req.rawBodyText);
    if (text) {
      const fromJson = tokenFromJson(text);
      if (fromJson) return fromJson;
      const fromForm = tokenFromForm(text);
      if (fromForm) return fromForm;
    }

    return null;
  }

  /**
   * 从请求里提取设备号（客户端后续请求带的是 device_key，不是 token）。
   * 优先级：
   *   header device-key / x-device-key / devicekey
   *   → query device_key / deviceKey
   *   → body（form-urlencoded 的 device_key=，或 JSON 顶层的 device_key / deviceKey）
   *
   * 注意：这里提取的是"设备线索"（封禁判定 / 会话关联用），不是身份记录；
   * RSA 加密长串由身份记录层（remember / sanitizeIdentityValue）拦截。
   */
  extractDeviceKey(req: IdentityRequestLike): string | null {
    const headers = normalizeHeaders(req.headers);
    for (const name of DEVICE_HEADERS) {
      const v = headerValue(headers, name);
      if (v) return v;
    }

    const fromQuery = deviceFromQuery(req.query);
    if (fromQuery) return fromQuery;

    const text = bodyText(req.body, req.rawBodyText);
    if (text) {
      const fromJson = deviceFromJson(text);
      if (fromJson) return fromJson;
      const fromForm = deviceFromForm(text);
      if (fromForm) return fromForm;
    }

    return null;
  }

  /**
   * 从请求里提取「用户 ID」（uid / userId / ...），**不含用户名**。
   *
   * 为什么单独抽一个：博喻部分接口（如 updateDeviceBattery）只带 uid 与 device_key，
   * 没有 userName。这类请求要能记到「谁」，但用户名必须留空——
   * 不能像以前那样把 deviceKey 冒充成 uid，那是两回事。
   *
   * F12.1 两层过滤：
   * - 字段名含 deviceKey/device_key 的一律跳过（不作为身份记录）；
   * - 值命中加密串启发式（>96 纯 base64 / 60+ 密文特征）直接丢弃。
   */
  extractUserKey(req: IdentityRequestLike): string | null {
    const headers = normalizeHeaders(req.headers);
    for (const name of USER_KEY_HEADERS) {
      if (isDeviceKeyField(name)) continue;
      const v = headerValue(headers, name);
      if (v && isPlausibleKey(v) && !isEncryptedBlob(v)) return v;
    }

    const fromQuery = userKeyFromQuery(req.query);
    if (fromQuery) return fromQuery;

    const text = bodyText(req.body, req.rawBodyText);
    if (text) {
      const fromJson = userKeyFromJson(text);
      if (fromJson) return fromJson;
      const fromForm = userKeyFromForm(text);
      if (fromForm) return fromForm;
    }
    return null;
  }

  /**
   * 命中即刷新 lastSeenAt（空闲 TTL），过期即删除。
   * 三条索引里指向同一个 Identity 的键都要一起淘汰，避免残留陈旧映射。
   */
  private fresh(
    key: string,
    hit: Identity | undefined,
    primary: Map<string, Identity>,
    ...others: Array<Map<string, Identity>>
  ): Identity | null {
    if (!hit) return null;
    const now = Date.now();
    if (now - hit.lastSeenAt > TTL_MS) {
      for (const m of [primary, ...others]) {
        for (const [k, v] of m) if (v === hit) m.delete(k);
      }
      return null;
    }
    hit.lastSeenAt = now;
    return hit;
  }

  /** TTL 清理 + 容量上限 */
  private prune(): void {
    const now = Date.now();
    for (const m of [this.byDevice, this.byToken, this.byAccount]) {
      for (const [key, val] of Array.from(m.entries())) {
        if (now - val.lastSeenAt > TTL_MS) m.delete(key);
      }
    }
    const overflow = this.byDevice.size + this.byToken.size + this.byAccount.size - MAX_ENTRIES;
    if (overflow > 0) {
      for (const m of [this.byDevice, this.byToken, this.byAccount]) {
        for (const key of Array.from(m.keys()).slice(0, PRUNE_BATCH)) m.delete(key);
      }
    }
  }
}

/** 去掉空白并把空串归一为 null */
function clean(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

/** Node 的 req.headers 已经是小写键，但这里仍做一次归一，兼容手工构造的对象 */
function normalizeHeaders(headers: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!headers) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function headerValue(headers: Record<string, unknown>, name: string): string | null {
  const raw = headers[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

function tokenFromQuery(query: unknown): string | null {
  if (!query) return null;
  if (typeof query === 'string') {
    const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
    const v = params.get('token');
    return v && v.trim() ? v.trim() : null;
  }
  if (typeof query === 'object') {
    const obj = query as Record<string, unknown>;
    const v = obj.token;
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
  }
  return null;
}

function deviceFromQuery(query: unknown): string | null {
  if (!query) return null;
  const pick = (params: URLSearchParams): string | null => {
    for (const name of ['device_key', 'deviceKey']) {
      const v = params.get(name);
      if (v && v.trim()) return v.trim();
    }
    return null;
  };
  if (typeof query === 'string') {
    return pick(new URLSearchParams(query.startsWith('?') ? query.slice(1) : query));
  }
  if (typeof query === 'object') {
    const obj = query as Record<string, unknown>;
    for (const name of ['device_key', 'deviceKey']) {
      const v = obj[name];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
    }
  }
  return null;
}

function bodyText(body: unknown, rawBodyText?: string): string | null {
  if (rawBodyText) return rawBodyText;
  if (!body) return null;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (typeof body === 'string') return body;
  return null;
}

function tokenFromJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') {
      const v = (parsed as Record<string, unknown>).token;
      if (typeof v === 'string' && v.trim()) return v.trim();
      const nested = (parsed as Record<string, unknown>).data;
      if (nested && typeof nested === 'object') {
        const nv = (nested as Record<string, unknown>).token;
        if (typeof nv === 'string' && nv.trim()) return nv.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function tokenFromForm(text: string): string | null {
  const m = /(?:^|&)token=([^&]+)/.exec(text);
  if (!m || !m[1]) return null;
  const rawValue = m[1].trim();
  if (!rawValue) return null;
  try {
    return decodeURIComponent(rawValue);
  } catch {
    // 非法百分号编码，退回原值
    return rawValue;
  }
}

/** JSON 只认顶层字段：登录响应里的 data.device_key 由调用方显式传进来 */
function deviceFromJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    for (const name of ['device_key', 'deviceKey']) {
      const v = obj[name];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function deviceFromForm(text: string): string | null {
  const m = /(?:^|&)(?:device_key|deviceKey)=([^&]+)/.exec(text);
  if (!m || !m[1]) return null;
  const rawValue = m[1].trim();
  if (!rawValue) return null;
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}

/** 长度与字符集兜底：防止把 token / base64 大块内容误当 uid */
function isPlausibleKey(v: string): boolean {
  return v.length > 0 && v.length <= 64;
}

/**
 * 是否短设备号（16 位 hex）——这种值不是真人 accountKey，不进 byAccount 索引。
 * 与 gateway/device-id-hints 的口径一致（32 位 uid 才是账号主键）。
 */
function isShortAccount(v: string): boolean {
  return /^[0-9a-f]{16}$/i.test(v);
}

function userKeyFromQuery(query: unknown): string | null {
  if (!query) return null;
  const pick = (get: (name: string) => string | null): string | null => {
    for (const name of USER_KEY_NAMES) {
      if (isDeviceKeyField(name)) continue;
      const v = get(name);
      if (v && isPlausibleKey(v) && !isEncryptedBlob(v)) return v;
    }
    return null;
  };

  if (typeof query === 'string') {
    const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
    return pick((n) => params.get(n));
  }
  if (typeof query === 'object') {
    const obj = query as Record<string, unknown>;
    return pick((n) => {
      const v = obj[n];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number') return String(v);
      if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
      return null;
    });
  }
  return null;
}

function userKeyFromJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    for (const name of USER_KEY_NAMES) {
      if (isDeviceKeyField(name)) continue;
      const v = obj[name];
      if (typeof v === 'string' && v.trim() && isPlausibleKey(v.trim()) && !isEncryptedBlob(v.trim())) return v.trim();
      if (typeof v === 'number') return String(v);
    }
    return null;
  } catch {
    return null;
  }
}

function userKeyFromForm(text: string): string | null {
  const m = /(?:^|&)(?:uid|userId|user_id|accountId|account_id)=([^&]+)/.exec(text);
  if (!m || !m[1]) return null;
  const raw = m[1].trim();
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return isPlausibleKey(decoded) && !isEncryptedBlob(decoded) ? decoded : null;
  } catch {
    return isPlausibleKey(raw) && !isEncryptedBlob(raw) ? raw : null;
  }
}
