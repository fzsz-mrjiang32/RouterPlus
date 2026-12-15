/**
 * 策略编辑器 → queryUserByDeviceKey 反查桥接。
 *
 * 背景（v0.9.7 编辑器缺失的一环）：
 *   策略是"发给某个设备"的，但编辑器里只有一堆 JSON 字段，没有"这条策略属于谁"。
 *   客户端自己就是用 queryUserByDeviceKey 把设备号换成人的：
 *
 *     LoginActivity（绑定页）
 *       deviceId = SafeController.getDeviceId(ctx)            // 16 位 hex
 *       POST user/queryUserByDeviceKey
 *       body: deviceKey = EncryptUtils.encrypt(deviceId)      // RSA 密文
 *       → status == 200 才算命中；否则把 msg 显示给用户
 *       → LoginActivity$8.onSuccess 里 gsonToBean(...)
 *
 *   服务端已有实现，**不要重写**：
 *     packages/server/src/traffic/ygk-lookup.client.ts
 *       - ygkLookupUserByDeviceKey({ deviceId | device, endpoint, timeoutMs, fetchImpl })
 *       - DEFAULT_YGK_LOOKUP_URL = 'https://s.boeyu.com/user/queryUserByDeviceKey'
 *       - RSA 1024 PKCS#1 v1.5、117 字节/块分块、三字段 deviceKey/jsonDevice/extraInfo
 *
 *   本模块只做"编辑器视角"的适配：入参归一 → 调既有客户端 → 输出可挂到策略上的身份。
 *
 * 铁律（沿用 identity-sanitize）：
 *   - RSA 密文 / 超长 base64 一律不当设备号（isEncryptedBlob / normalizeDeviceId 拦截）；
 *   - 32 位 hex（uid）、FZ 账号、中文姓名一律不当设备号；
 *   - 反查拿到的 token **丢弃不存**（与 ygk-lookup 一致）；
 *   - 任何失败都返回 ok:false，不 throw（编辑器不能因为反查挂了就白屏）。
 */

import {
  ygkLookupUserByDeviceKey,
  DEFAULT_YGK_LOOKUP_URL,
  type YgkFetchLike,
  type YgkDeviceSource,
} from '../traffic/ygk-lookup.client';
import { normalizeDeviceId, isShortDeviceId, isHumanIdentity } from '../gateway/device-id-hints';
import { isEncryptedBlob } from '../common/identity-sanitize';

/** 编辑器侧反查入参 */
export interface StrategyLookupInput {
  /** 用户在搜索框里粘的东西：可能是 16 位设备号、也可能是设备序列号/MAC */
  raw?: string | null;
  /** 已明确的 16 位设备号（优先级最高） */
  deviceId?: string | null;
  /** 已知 hw 三分支来源（没有 16 位设备号时，由服务端派生 did） */
  device?: YgkDeviceSource | null;
  /** 反查端点覆盖（AppConfig.deviceLookupUrl） */
  endpoint?: string | null;
  /** 超时毫秒 */
  timeoutMs?: number;
  /** 注入 fetch（单测用） */
  fetchImpl?: YgkFetchLike;
}

/** 反查得到的身份（可直接挂到策略草稿上） */
export interface StrategyIdentity {
  /** 账号主键（响应 data.uid），策略归属用它，不要用 userName */
  accountKey: string;
  /** 展示名：`userName（name）` */
  displayName: string | null;
  /** 真实姓名 */
  name: string | null;
  /** 组织/班级 */
  organName: string | null;
}

/** 反查结果 */
export interface StrategyLookupResult {
  ok: boolean;
  /** 失败原因（未绑定 / 网络错误 / 参数非法），ok:true 时为 null */
  message: string | null;
  /** 命中身份（未绑定时为空数组） */
  identities: StrategyIdentity[];
  /** 本次实际使用的设备号（16 位大写 hex 或明文设备号） */
  deviceId: string;
  /** 本次请求是否走了缓存 */
  cached: boolean;
}

/** 入参归一结果 */
export interface NormalizedLookupInput {
  ok: boolean;
  message: string | null;
  deviceId: string | null;
  device: YgkDeviceSource | null;
}

/**
 * 归一编辑器输入。
 *
 * 判定顺序：
 *   1. 显式 deviceId 且形如 16 位 hex → 用它
 *   2. raw 能归一成设备号（16 位 hex 转大写 / 短明文原样）→ 用它
 *   3. raw 是 RSA 密文 → 明确报错（客户端 encrypt 后的密文无法反解，必须让用户给明文设备号）
 *   4. raw 是 uid / FZ 账号 / 中文姓名 → 明确报错（这些不是设备号，反查接口不认）
 *   5. 都没有但给了 device 三分支 → 交给 ygk 派生
 */
export function normalizeLookupInput(input: StrategyLookupInput): NormalizedLookupInput {
  const fail = (message: string): NormalizedLookupInput => ({ ok: false, message, deviceId: null, device: null });

  const explicit = normalizeDeviceId(input.deviceId ?? null);
  if (explicit) return { ok: true, message: null, deviceId: explicit, device: null };

  const raw = typeof input.raw === 'string' ? input.raw.trim() : '';
  if (raw) {
    if (isEncryptedBlob(raw)) {
      return fail(
        '这是一段 RSA 密文（客户端 EncryptUtils.encrypt 的产物），无法反解。请填客户端原始的 16 位设备号。',
      );
    }
    if (isHumanIdentity(raw)) {
      return fail('这是账号/姓名（uid 或 FZ 账号），不是设备号。反查接口要的是 16 位设备号。');
    }
    const normalized = normalizeDeviceId(raw);
    if (normalized) return { ok: true, message: null, deviceId: normalized, device: null };
    return fail('无法识别的设备号格式：需 16 位十六进制，或 4~128 位明文设备标识。');
  }

  if (input.device) return { ok: true, message: null, deviceId: null, device: input.device };

  return fail('请填写设备号，或提供序列号 / MAC / Android ID 之一。');
}

/** 缓存条目 */
interface CacheEntry {
  at: number;
  result: StrategyLookupResult;
}

/** 默认缓存时长：5 分钟。反查打的是厂商接口，编辑器里反复点不该每次都出去。 */
export const LOOKUP_CACHE_TTL_MS = 5 * 60 * 1000;
/** 缓存容量上限（简单 LRU，防止长时间运行内存涨） */
export const LOOKUP_CACHE_MAX = 200;

const cache = new Map<string, CacheEntry>();

/** 清空缓存（单测与"强制刷新"按钮用） */
export function clearLookupCache(): void {
  cache.clear();
}

function cacheGet(key: string): StrategyLookupResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > LOOKUP_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // 命中后移到队尾，维持 LRU 顺序
  cache.delete(key);
  cache.set(key, hit);
  return { ...hit.result, cached: true };
}

function cacheSet(key: string, result: StrategyLookupResult): void {
  if (result.ok) {
    cache.set(key, { at: Date.now(), result });
    while (cache.size > LOOKUP_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}

/**
 * 反查设备绑定的用户。
 *
 * 返回结构里的 `accountKey` 是策略归属主键（响应 uid）。
 * 反查失败（未绑定）时 identities 为空，message 说明原因，**不抛异常**。
 */
export async function lookupStrategyOwner(input: StrategyLookupInput): Promise<StrategyLookupResult> {
  const norm = normalizeLookupInput(input);
  if (!norm.ok) {
    return { ok: false, message: norm.message, identities: [], deviceId: '', cached: false };
  }

  const cacheKey = norm.deviceId ?? JSON.stringify(norm.device);
  const hit = cacheGet(cacheKey);
  if (hit) return hit;

  const outcome = await ygkLookupUserByDeviceKey({
    deviceId: norm.deviceId,
    device: norm.device,
    endpoint: input.endpoint ?? DEFAULT_YGK_LOOKUP_URL,
    timeoutMs: input.timeoutMs ?? 5000,
    fetchImpl: input.fetchImpl,
  });

  const identities: StrategyIdentity[] = outcome.users.map((u) => ({
    accountKey: u.accountKey,
    displayName: u.userName,
    name: u.name,
    organName: u.organName,
  }));

  const result: StrategyLookupResult = {
    ok: outcome.ok && identities.length > 0,
    message: outcome.ok && identities.length === 0 ? '接口返回成功但未带绑定用户' : outcome.message,
    identities,
    deviceId: outcome.deviceId || norm.deviceId || '',
    cached: false,
  };

  cacheSet(cacheKey, result);
  return result;
}

/**
 * 从一条策略 JSON 里推断它可能属于谁（只读本地线索，不发请求）。
 *
 * 用途：编辑器打开一条已有策略时，先把能确定的身份显示出来，
 * 不确定的再让用户点"反查"。这样离线也能看到归属。
 *
 * 线索优先级（与 identity-sanitize 的结论一致：用户名/uid 才是主键）：
 *   strategy.dependentName  → 展示名
 *   strategy.strategyName   → 常常形如 "xxx的策略"
 *   strategy.strategyId     → 仅作参考，不展示成身份
 */
export interface StrategyOwnerHint {
  /** 推断出的展示名（可能为 null） */
  displayName: string | null;
  /** 推断依据 */
  source: 'dependentName' | 'strategyName' | null;
  /** 策略自带 id */
  strategyId: string | null;
  /** 策略名 */
  strategyName: string | null;
}

export function inferStrategyOwner(policy: unknown): StrategyOwnerHint {
  const empty: StrategyOwnerHint = { displayName: null, source: null, strategyId: null, strategyName: null };
  if (!policy || typeof policy !== 'object') return empty;
  const strategy = (policy as Record<string, unknown>).strategy;
  if (!strategy || typeof strategy !== 'object') return empty;
  const s = strategy as Record<string, unknown>;

  const dependentName = typeof s.dependentName === 'string' ? s.dependentName.trim() : '';
  const strategyName = typeof s.strategyName === 'string' ? s.strategyName.trim() : '';
  const strategyId = typeof s.strategyId === 'string' ? s.strategyId.trim() : '';

  const hint: StrategyOwnerHint = {
    displayName: null,
    source: null,
    strategyId: strategyId || null,
    strategyName: strategyName || null,
  };

  if (dependentName) {
    hint.displayName = dependentName;
    hint.source = 'dependentName';
    return hint;
  }
  if (strategyName) {
    hint.displayName = strategyName;
    hint.source = 'strategyName';
  }
  return hint;
}

/**
 * 判断某个字符串是否可作为设备号直接反查（编辑器输入框的即时校验用）。
 */
export function isLookupableDeviceId(raw: unknown): boolean {
  const v = normalizeDeviceId(raw);
  return v !== null && (isShortDeviceId(v) || v.length >= 4);
}
