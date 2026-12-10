/**
 * v0.9.6 身份归集服务。
 *
 * 链路：16 位 hex deviceId（boeyu_device_id）
 *   → DeviceLookupService.lookupAuto()（ygk query 协议反查真人，5s 超时、失败不 throw）
 *   → users[0] 的 accountKey(uid)/userName/name/organName 作为真实身份
 *   → ygkEncryptPayload(did) 用公钥计算加密 token
 *   → TrafficLog 批量 updateMany，把 deviceIds 含 did、deviceKey = did 或加密 token、
 *     userName/accountKey 曾是 did、以及本来就是该真人的历史行，全部归到真人名下。
 *
 * 铁律：
 * - 只发 query 类反查请求（DeviceLookupService 统一入口）；
 * - 反查失败仍允许原请求落库（did 记在 deviceIds/userName，前端标「待识别」）；
 * - 加密 token 计算失败不影响落库与归集；
 * - deviceIds 数组原样保留，updateMany 批量写，不逐行更新。
 */

import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isShortDeviceId } from '../gateway/device-id-hints';
import { DeviceLookupService, type DeviceLookupUser, type FetchLike } from './device-lookup.service';
import { ygkEncryptPayload, type YgkFetchLike } from './ygk-lookup.client';

/** 单次反查解析结果（未写库） */
export interface DeviceIdentityResolution {
  ok: boolean;
  message: string | null;
  deviceId: string;
  accountKey: string | null;
  userName: string | null;
  /** RSA 公钥加密后的 did token；匹配历史 deviceKey 用；失败为 null */
  encryptedToken: string | null;
}

/**
 * v0.10.3：反查缓存策略重定。
 *
 * 历史问题：成功只缓存 10min、失败还做 1min 负缓存，导致「多维反查时好时坏」——
 * 同一台设备 10min 后重新打外部接口，外部接口一抖动就整行身份丢失；
 * 而失败结果被缓存 1min 又会把「临时抖动」放大成 1 分钟的稳定错误。
 *
 * 新口径：
 * - 成功 → 缓存 14 天（设备换绑属低频事件，由 resolve(force=true) 手动击穿）；
 * - 失败 → **不缓存**，下一次请求立即重试（临时故障自愈，不放大抖动）。
 */
const RESOLUTION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 反查 + 历史归集的最终结果 */
export interface DeviceIdentityMergeResult extends DeviceIdentityResolution {
  /** 本次 updateMany 命中的历史行数 */
  matched: number;
}

/** did 大小写两种形态（历史数据可能存小写） */
function deviceIdVariants(deviceId: string): string[] {
  const upper = String(deviceId ?? '').trim().toUpperCase();
  const lower = upper.toLowerCase();
  return upper === lower ? [upper] : [upper, lower];
}

/** 反查结果展示名：ygk 客户端已合并 `userName（name）`，缺展示名时回退 name */
export function composeLookupUserName(user: DeviceLookupUser | null | undefined): string | null {
  if (!user) return null;
  const userName = String(user.userName ?? '').trim();
  const name = String(user.name ?? '').trim();
  if (userName) return userName;
  if (name) return name;
  return null;
}

/**
 * 早退路径入库前的身份字段决策（纯函数，便于单测）：
 * 反查命中真人 → 写真人 accountKey/userName；未命中 → 回退调用方原有口径
 * （如设备封禁下 deviceKey 加密串不能冒充 accountKey）。
 */
export function earlyIdentityFields(
  resolution: DeviceIdentityResolution | null | undefined,
  fallback: { accountKey: string | null; userName: string | null },
): { accountKey: string | null; userName: string | null } {
  if (resolution?.ok && resolution.accountKey) {
    return {
      accountKey: resolution.accountKey,
      userName: resolution.userName ?? fallback.userName,
    };
  }
  return fallback;
}

/**
 * 历史归集 WHERE 条件（纯函数，spec 直接断言 SQL 口径）。
 * 命中任一条即归入真人：
 *   1. deviceIds JSON 文本含 did（大小写两形态）
 *   2. deviceKey = did（大小写两形态）
 *   3. deviceKey = 公钥加密 token
 *   4. userName / accountKey 仍是 did（反查前落的「待识别」行）
 *   5. accountKey / userName 本来就是该真人（幂等重跑）
 */
export function buildMergeWhere(
  deviceId: string,
  encryptedToken: string | null,
  user: DeviceLookupUser,
): Prisma.TrafficLogWhereInput {
  const or: Prisma.TrafficLogWhereInput[] = [];
  for (const did of deviceIdVariants(deviceId)) {
    or.push({ deviceIds: { contains: did } });
    or.push({ deviceKey: did });
    or.push({ userName: did });
    or.push({ accountKey: did });
  }
  if (encryptedToken) or.push({ deviceKey: encryptedToken });
  const accountKey = String(user.accountKey ?? '').trim();
  const userName = composeLookupUserName(user);
  if (accountKey) or.push({ accountKey });
  if (userName) or.push({ userName });
  return { OR: or };
}

@Injectable()
export class IdentityMergeService {
  private readonly logger = new Logger(IdentityMergeService.name);
  /** 同一 did 并发请求共用一次反查（5s 窗口内自然去重） */
  private readonly inFlight = new Map<string, Promise<DeviceIdentityResolution>>();
  /** 按设备 id 缓存反查结果（成功 14 天 / 失败不缓存） */
  private readonly cache = new Map<string, { at: number; value: DeviceIdentityResolution }>();
  /** 已完成的批量归集标记：同一 did + 真人只跑一次 updateMany */

  constructor(
    private readonly prisma: PrismaService,
    private readonly deviceLookup: DeviceLookupService,
  ) {}

  /**
   * 只反查 + 算 token，不写库。任何失败返回 ok:false，绝不 throw。
   */
  async resolve(
    deviceId: string,
    fetchImpl?: FetchLike,
    force = false,
  ): Promise<DeviceIdentityResolution> {
    const did = String(deviceId ?? '').trim().toUpperCase();
    const empty: DeviceIdentityResolution = {
      ok: false,
      message: null,
      deviceId: did,
      accountKey: null,
      userName: null,
      encryptedToken: null,
    };
    if (!isShortDeviceId(did)) return { ...empty, message: '不是 16 位 hex deviceId，跳过反查' };

    const cached = this.cache.get(did);
    // 只缓存成功结果；失败结果不缓存，下次请求立即重试
    if (!force && cached && cached.value.ok) {
      if (Date.now() - cached.at < RESOLUTION_TTL_MS) return cached.value;
      this.cache.delete(did);
    }

    const pending = this.inFlight.get(did);
    if (pending) return pending;
    const task = this.doResolve(did, fetchImpl);
    this.inFlight.set(did, task);
    try {
      const value = await task;
      // 仅成功结果入缓存；失败（ok:false）不入，避免负缓存放大抖动
      if (value.ok) this.cache.set(did, { at: Date.now(), value });
      return value;
    } finally {
      this.inFlight.delete(did);
    }
  }

  private async doResolve(did: string, fetchImpl?: FetchLike): Promise<DeviceIdentityResolution> {
    const base: DeviceIdentityResolution = {
      ok: false,
      message: null,
      deviceId: did,
      accountKey: null,
      userName: null,
      encryptedToken: null,
    };
    let lookup;
    try {
      // 自动入口走 DeviceLookupService 统一协议分发；fetchImpl 仅 spec 注入
      lookup = await this.deviceLookup.lookupAuto(did, (fetchImpl ?? fetch) as YgkFetchLike);
    } catch (e) {
      return { ...base, message: `反查失败: ${String(e instanceof Error ? e.message : e)}` };
    }
    if (!lookup.ok || lookup.users.length === 0) {
      return { ...base, message: lookup.message ?? '反查未返回绑定用户' };
    }
    const user = lookup.users[0];
    const userName = composeLookupUserName(user);
    const rawAccountKey = String(user.accountKey ?? '').trim();
    // v0.11.2：上游偶尔只返回 userName（或 uid 被误填成设备号）。
    // 此时不能整条丢弃——否则该设备号的所有请求都停在「待识别」。
    // 用户名是本仓库的唯一主键，拿它兜底 accountKey 仍可归集/筛选。
    const accountKey = rawAccountKey && !isShortDeviceId(rawAccountKey) ? rawAccountKey : userName ?? '';
    if (!accountKey) {
      return { ...base, message: '反查返回的用户 ID 与用户名都无效，跳过归集' };
    }
    // token 仅用于匹配历史行的 deviceKey；算不出来不影响落库
    let encryptedToken: string | null = null;
    try {
      encryptedToken = ygkEncryptPayload(did);
    } catch (e) {
      this.logger.warn(`加密 token 计算失败(${did}): ${String(e)}`);
    }
    return {
      ok: true,
      message: null,
      deviceId: did,
      accountKey,
      userName,
      encryptedToken,
    };
  }

  /**
   * 批量归集历史行：只改 userName / accountKey，保留 deviceIds 数组与其他字段。
   * 失败返回 0 并告警，绝不 throw（不能影响流量代理）。
   */
  async mergeHistory(did: string, identity: DeviceIdentityResolution): Promise<number> {
    if (!identity.ok || !identity.accountKey) return 0;
    // v0.11.2 修复「同一个设备号，上面有真人、下面仍然是裸 did」：
    // 旧实现用 did|账号 标记只归集一次，之后到达的行再也不会被 UPDATE。
    // 现在每次成功反查都重跑 updateMany（WHERE 已限定该 did，行命中才会写），
    // 让先失败、后成功的行也能补上真人身份。
    const user: DeviceLookupUser = {
      accountKey: identity.accountKey,
      userName: identity.userName,
    };
    try {
      const result = await this.prisma.trafficLog.updateMany({
        where: buildMergeWhere(did, identity.encryptedToken, user),
        data: {
          accountKey: identity.accountKey,
          ...(identity.userName ? { userName: identity.userName } : {}),
        },
      });
      return result.count;
    } catch (e) {
      this.logger.warn(`历史归集失败(${did}): ${String(e)}`);
      return 0;
    }
  }

  /**
   * 反查 + 批量归集（后台重试 mutation 用）。
   * force=true：跳过 TTL 缓存，重新发起 query 反查；归集标记也清除以便重跑。
   */
  async resolveAndMerge(
    deviceId: string,
    fetchImpl?: FetchLike,
  ): Promise<DeviceIdentityMergeResult> {
    // 强制重查（force=true）后总是重新归集，不再依赖一次性标记。
    const resolution = await this.resolve(deviceId, fetchImpl, true);
    const matched = await this.mergeHistory(resolution.deviceId, resolution);
    return { ...resolution, matched };
  }
}
