/**
 * boeyu 身份解析插件（v0.11.1）。
 *
 * 从 `gateway/identity-runner.service.ts` 剥离出来的客户端专属逻辑：
 *   - 登录 / getUserStatus / getUserStrategy 响应的字段解析；
 *   - 展示名合并（账号 + 真实姓名）；
 *   - 会话落库所需的 accountKey / userName / deviceKey 推导。
 *
 * 核心（identity-runner）只做「按 kind 分派」，不再认识 boeyu 的字段名。
 */

import type { Identity, IdentityService } from '../../traffic/identity.service';
import { sanitizeIdentityValue } from '../../common/identity-sanitize';
import {
  accountKeyFromDeviceClue,
  extractDeviceIdHints,
  isShortDeviceId,
  pickShortDeviceId,
} from '../../gateway/device-id-hints';
import {
  BOEYU_DEVICE_KEY_FIELDS,
  BOEYU_PLAIN_DEVICE_FIELDS,
  BOEYU_REAL_NAME_FIELDS,
  BOEYU_TOKEN_FIELDS,
  BOEYU_USER_ID_FIELDS,
  BOEYU_USER_NAME_FIELDS,
} from './boeyu.fields';

/** boeyu 响应信封 */
export interface BoeyuEnvelope {
  status?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

/** 请求上下文（与 IdentityContext 结构一致，插件不依赖核心类型） */
export interface BoeyuRequestContext {
  headers: Record<string, unknown>;
  query: Record<string, unknown>;
  body: unknown;
  rawBodyText?: string;
  method: string;
  path: string;
}

export interface BoeyuResponseOptions {
  token: string | null;
  deviceKey: string | null;
  isSessionEndpoint: boolean;
  isStrategy: boolean;
}

/** 取第一个非空字符串（数字转字符串） */
export function pickFromList(d: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = d[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
}

/** 登录账号（FZ4779118240 这类机器账号） */
export function pickUserName(d: Record<string, unknown>): string | null {
  return pickFromList(d, BOEYU_USER_NAME_FIELDS);
}

/**
 * 会话展示名：登录账号 + 真实姓名，合并成 `FZ4779118240（王玉玲）`。
 * 只显示账号时运维对不上人；只显示姓名时同名学生分不开。
 */
export function displayUserName(d: Record<string, unknown>): string | null {
  const account = pickUserName(d);
  const realName = pickFromList(d, BOEYU_REAL_NAME_FIELDS);
  if (account && realName && account !== realName) return `${account}（${realName}）`;
  return sanitizeIdentityValue(account ?? realName);
}

/** 请求侧：从 header / query / body 抽取设备号与 Authorization 令牌 */
export function inspect(
  ctx: BoeyuRequestContext,
  token: string | null,
  deviceKey: string | null,
  deviceIdHint: string | null,
): { token: string | null; deviceKey: string | null; deviceIdHint: string | null } {
  return { token, deviceKey, deviceIdHint };
}

/**
 * 响应侧：从登录 / 策略下发响应里补全身份。
 * 只有 status=200 才建档（失败响应里的字段不可信）。
 */
export function onJsonResponse(
  identity: IdentityService,
  ctx: BoeyuRequestContext,
  json: BoeyuEnvelope,
  opts: BoeyuResponseOptions,
): Identity | null {
  const d = (json.data ?? {}) as Record<string, unknown>;

  if (opts.isSessionEndpoint && json.status === 200) {
    const token = pickFromList(d, BOEYU_TOKEN_FIELDS) ?? opts.token;
    const userName = displayUserName(d);
    const deviceKeyCandidates = [
      ...extractDeviceIdHints({ headers: {}, query: ctx.query, body: ctx.body, rawBodyText: ctx.rawBodyText }),
      pickFromList(d, BOEYU_PLAIN_DEVICE_FIELDS),
      opts.deviceKey,
    ];
    const deviceKey = pickFromList(d, BOEYU_DEVICE_KEY_FIELDS) ?? opts.deviceKey;
    // userId / uid 与 userName 是两条独立线索：有的响应只给 uid，用户名必须留空。
    // F12.1：RSA 密文清洗；v0.9.6：16 位 hex 设备号只留作 deviceIdHint，不冒充真人 accountKey。
    const userIdCandidate = pickFromList(d, BOEYU_USER_ID_FIELDS);
    const accountKey = sanitizeIdentityValue(userIdCandidate);
    const deviceIdHint = pickShortDeviceId([...deviceKeyCandidates, userIdCandidate]);
    const safeAccountKey = isShortDeviceId(accountKey) ? null : accountKey;
    if (userName || safeAccountKey) {
      identity.remember({ token, userName: userName ?? null, accountKey: safeAccountKey, deviceKey });
      return {
        userName: userName ?? null,
        accountKey: safeAccountKey,
        deviceKey,
        deviceIdHint,
        lastSeenAt: Date.now(),
      };
    }
    return null;
  }

  if (opts.isStrategy && opts.token) {
    const userName = displayUserName(d);
    const deviceKey = pickFromList(d, BOEYU_DEVICE_KEY_FIELDS) ?? opts.deviceKey;
    const userIdCandidate = pickFromList(d, BOEYU_USER_ID_FIELDS);
    const accountKey = sanitizeIdentityValue(userIdCandidate);
    const deviceIdHint = pickShortDeviceId([deviceKey, userIdCandidate, opts.deviceKey]);
    const safeAccountKey = isShortDeviceId(accountKey) ? null : accountKey;
    if (userName || safeAccountKey) {
      identity.remember({ token: opts.token, userName: userName ?? null, accountKey: safeAccountKey, deviceKey });
      return {
        userName: userName ?? null,
        accountKey: safeAccountKey,
        deviceKey,
        deviceIdHint,
        lastSeenAt: Date.now(),
      };
    }
  }
  return null;
}

/** 会话观测：登录 / getUserStatus 成功后返回落库所需字段 */
export function loginRecord(
  json: BoeyuEnvelope,
  hint: { token: string | null; deviceKey: string | null },
): {
  accountKey: string;
  userName: string | null;
  deviceKey: string | null;
  deviceIdHint: string | null;
  token: string | null;
} | null {
  if (json.status !== 200) return null;
  const d = (json.data ?? {}) as Record<string, unknown>;
  const deviceKey = pickFromList(d, BOEYU_DEVICE_KEY_FIELDS) ?? hint.deviceKey;
  const userIdCandidate = pickFromList(d, BOEYU_USER_ID_FIELDS);
  // F12.1：uid 优先且过加密串清洗；v0.9.6：16 位 hex 设备号不冒充 accountKey
  const uid = sanitizeIdentityValue(userIdCandidate);
  const accountKey = (!isShortDeviceId(uid) ? uid : null) ?? accountKeyFromDeviceClue(hint.deviceKey) ?? 'unknown';
  return {
    accountKey,
    userName: displayUserName(d),
    deviceKey,
    deviceIdHint: pickShortDeviceId([deviceKey, userIdCandidate, hint.deviceKey]),
    token: hint.token,
  };
}
