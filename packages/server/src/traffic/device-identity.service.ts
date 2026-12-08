import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { persistableDeviceKey } from '../common/identity-sanitize';
import { fromJsonText, toJsonText } from '../common/json-field';
import { normalizeIpKey } from './ip-identity.service';

/** DeviceIdentity.users 数组项（JSON 文本落库） */
export interface DeviceUserBinding {
  accountKey: string;
  userName: string | null;
  deviceKey: string | null;
  firstAt: string;
  lastAt: string;
}

/** 用户身份解析结果（resolveUserIdentity 的输出，供流量查询降级链使用） */
export interface IdentityMatch {
  /** 关联到的 deviceId 集合（≤20，超限截断） */
  deviceIds: string[];
  /** 上述 deviceId 对应行的 ips 并集（≤100） */
  ips: string[];
  /** 匹配口径：deviceId（仅 ID）/ deviceId+ip（ID+IP 推测）/ none（未命中） */
  matchMode: 'deviceId' | 'deviceId+ip' | 'none';
}

const MAX_IPS_PER_IDENTITY = 50;
const MAX_USERS_PER_IDENTITY = 20;
const MAX_IPS_FOR_QUERY = 100;

/**
 * 设备身份绑定服务（F10.5/F10.9）。
 *
 * observe() 由 proxy.middleware 在响应发出后 fire-and-forget 调用：
 * - deviceId 不存在 → create
 * - 存在 → hitCount+1、lastSeenAt=now、ips/users 数组合并去重（users 以 accountKey 为键）
 * 全程失败只 warn，绝不影响转发。
 */
@Injectable()
export class DeviceIdentityService {
  private readonly logger = new Logger(DeviceIdentityService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 登记一次设备号出现。fire-and-forget：调用方 .catch(() => undefined)。
   * @param deviceIds 提取到的设备号（已去重）
   * @param clientIp 本次出现来源 IP（自动去 ::ffff: 前缀）
   * @param geo 本次出现位置归属（与 TrafficLog.clientIpGeo 同口径）
   * @param user 绑定用户（resolvedIdentity 解析结果；可空）
   */
  async observe(
    deviceIds: readonly string[],
    clientIp: string | null,
    geo: string,
    user?: { accountKey?: string | null; userName?: string | null; deviceKey?: string | null } | null,
  ): Promise<void> {
    const ip = normalizeIpKey(clientIp);
    const now = new Date();
    for (const deviceId of deviceIds) {
      try {
        await this.upsertOne(deviceId, ip, geo, user, now);
      } catch (e) {
        // 竞态（并发 upsert）或瞬时故障：跳过本条，不影响其余
        this.logger.warn(`DeviceIdentity upsert 失败(${deviceId}): ${String(e)}`);
      }
    }
  }

  private async upsertOne(
    deviceId: string,
    ip: string,
    geo: string,
    user: { accountKey?: string | null; userName?: string | null; deviceKey?: string | null } | null | undefined,
    now: Date,
  ): Promise<void> {
    const existing = await this.prisma.deviceIdentity.findUnique({ where: { deviceId } });
    if (!existing) {
      const users: DeviceUserBinding[] = [];
      if (user?.accountKey) {
        users.push({
          accountKey: user.accountKey,
          userName: user.userName ?? null,
          deviceKey: persistableDeviceKey(user.deviceKey),
          firstAt: now.toISOString(),
          lastAt: now.toISOString(),
        });
      }
      await this.prisma.deviceIdentity.create({
        data: {
          deviceId,
          hitCount: 1,
          lastSeenAt: now,
          ips: toJsonText(ip ? [ip] : []),
          users: toJsonText(users),
          lastGeo: geo ?? '',
        },
      });
      return;
    }

    const ips = mergeLimit(fromJsonText<string[]>(existing.ips, []), ip ? [ip] : [], MAX_IPS_PER_IDENTITY);
    const users = mergeUsers(fromJsonText<DeviceUserBinding[]>(existing.users, []), user, now);
    await this.prisma.deviceIdentity.update({
      where: { deviceId },
      data: {
        hitCount: { increment: 1 },
        lastSeenAt: now,
        ips: toJsonText(ips),
        users: toJsonText(users),
        lastGeo: geo || existing.lastGeo,
      },
    });
  }

  /**
   * 删除设备身份行（F12.4）：audit 由 GraphQL resolver 层写（device.delete）。
   * 不存在返回 false；失败抛给调用方转 ok:false（不在转发热路径上）。
   */
  async remove(deviceId: string): Promise<boolean> {
    const key = String(deviceId ?? '').trim();
    if (!key) return false;
    const result = await this.prisma.deviceIdentity.deleteMany({ where: { deviceId: key } });
    if (result.count > 0) this.logger.log(`DeviceIdentity 已删除: ${key}`);
    return result.count > 0;
  }

  /** 按设备号取单条身份（弹层展示用） */
  async byDeviceId(deviceId: string): Promise<{
    deviceId: string;
    firstSeenAt: Date;
    lastSeenAt: Date;
    hitCount: number;
    ips: string[];
    users: DeviceUserBinding[];
    lastGeo: string;
  } | null> {
    const row = await this.prisma.deviceIdentity.findUnique({ where: { deviceId: String(deviceId ?? '') } });
    if (!row) return null;
    return {
      deviceId: row.deviceId,
      firstSeenAt: row.firstSeenAt,
      lastSeenAt: row.lastSeenAt,
      hitCount: row.hitCount,
      ips: fromJsonText<string[]>(row.ips, []),
      users: fromJsonText<DeviceUserBinding[]>(row.users, []),
      lastGeo: row.lastGeo,
    };
  }

  /**
   * 用户（accountKey）→ 设备身份解析（F10.9 三级口径的 a/b 两步）：
   * a. ID 匹配：users 包含 accountKey 的 DeviceIdentity → deviceId 集合（≤20）
   * b. IP 推测：上述行的 ips 并集（≤100）
   * 都为空 → matchMode='none'，调用方回退 userName 过滤。
   */
  async resolveUserIdentity(userId: string): Promise<IdentityMatch> {
    const key = String(userId ?? '').trim();
    const empty: IdentityMatch = { deviceIds: [], ips: [], matchMode: 'none' };
    if (!key) return empty;
    try {
      const rows = await this.prisma.deviceIdentity.findMany({
        where: { users: { contains: key } },
        take: 50,
      });
      const deviceIds: string[] = [];
      for (const row of rows) {
        const users = fromJsonText<DeviceUserBinding[]>(row.users, []);
        if (!users.some((u) => u.accountKey === key)) continue;
        deviceIds.push(row.deviceId);
        if (deviceIds.length >= 20) break;
      }
      if (deviceIds.length === 0) return empty;
      const ipSet = new Set<string>();
      for (const deviceId of deviceIds) {
        const row = rows.find((r) => r.deviceId === deviceId);
        for (const ip of fromJsonText<string[]>(row?.ips ?? '[]', [])) {
          ipSet.add(ip);
          if (ipSet.size >= MAX_IPS_FOR_QUERY) break;
        }
        if (ipSet.size >= MAX_IPS_FOR_QUERY) break;
      }
      return { deviceIds, ips: [...ipSet], matchMode: 'deviceId+ip' };
    } catch (e) {
      this.logger.warn(`resolveUserIdentity 失败，降级为空结果: ${String(e)}`);
      return empty;
    }
  }
}

/** 数组合并去重 + FIFO 上限淘汰 */
function mergeLimit(existing: readonly string[], incoming: readonly string[], limit: number): string[] {
  const set = new Set(existing);
  for (const item of incoming) {
    if (set.has(item)) continue;
    set.add(item);
  }
  const merged = [...set];
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

/** users 合并：以 accountKey 为键；userName 变更时覆盖更新；FIFO 上限 20 */
function mergeUsers(
  existing: readonly DeviceUserBinding[],
  user: { accountKey?: string | null; userName?: string | null; deviceKey?: string | null } | null | undefined,
  now: Date,
): DeviceUserBinding[] {
  if (!user?.accountKey) return [...existing];
  const key = user.accountKey;
  const list = [...existing];
  const idx = list.findIndex((u) => u.accountKey === key);
  if (idx >= 0) {
    const prev = list[idx];
    list[idx] = { ...prev, userName: user.userName ?? prev.userName, deviceKey: persistableDeviceKey(user.deviceKey) ?? prev.deviceKey, lastAt: now.toISOString() };
  } else {
    list.push({
      accountKey: key,
      userName: user.userName ?? null,
      deviceKey: persistableDeviceKey(user.deviceKey),
      firstAt: now.toISOString(),
      lastAt: now.toISOString(),
    });
  }
  // 按 lastAt 新→旧排序，超出上限淘汰最旧
  list.sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0));
  return list.slice(0, MAX_USERS_PER_IDENTITY);
}
