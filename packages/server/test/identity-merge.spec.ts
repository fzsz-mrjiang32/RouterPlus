import { describe, expect, it, vi } from 'vitest';
import {
  buildMergeWhere,
  composeLookupUserName,
  IdentityMergeService,
  type DeviceIdentityResolution,
} from '../src/traffic/identity-merge.service';
import type { DeviceLookupResult } from '../src/traffic/device-lookup.service';

const DID = '0974E2C36D565AB9';
const UID = '5209988076af4a34b4aadc76912a5367';
const USER = 'FZ4779118240（王玉玲）';

/** 只记录 updateMany 调用的假 Prisma（不碰真实 DB） */
function makePrisma(count: number): {
  prisma: never;
  calls: Array<{ where: unknown; data: unknown }>;
} {
  const calls: Array<{ where: unknown; data: unknown }> = [];
  const prisma = {
    trafficLog: {
      updateMany: async (args: { where: unknown; data: unknown }) => {
        calls.push(args);
        return { count };
      },
    },
  };
  return { prisma: prisma as never, calls };
}

function makeLookup(result: DeviceLookupResult, fail = false): never {
  return {
    lookupAuto: async () => {
      if (fail) throw new Error('lookup boom');
      return result;
    },
  } as never;
}

const successLookup: DeviceLookupResult = {
  ok: true,
  message: null,
  users: [{ accountKey: UID, userName: USER, name: '王玉玲', organName: '一年级' }],
};

describe('v0.9.6 deviceId 反查 + 历史归集', () => {
  it('反查成功：真人身份 + 公钥 token + 批量 UPDATE 命中行数', async () => {
    const { prisma, calls } = makePrisma(7);
    const service = new IdentityMergeService(prisma, makeLookup(successLookup));
    const result = await service.resolveAndMerge(DID.toLowerCase());

    expect(result.ok).toBe(true);
    expect(result.deviceId).toBe(DID);
    expect(result.accountKey).toBe(UID);
    expect(result.userName).toBe(USER);
    expect(result.encryptedToken).toBeTruthy();
    expect(result.matched).toBe(7);
    expect(calls).toHaveLength(1); // 批量 updateMany，不逐行
    expect(calls[0].data).toEqual({ accountKey: UID, userName: USER });
    expect(JSON.stringify(calls[0].where)).toContain(`"contains":"${DID}"`);
    expect(JSON.stringify(calls[0].where)).toContain(`"contains":"${DID.toLowerCase()}"`);
    // 加密 token 作为 deviceKey 匹配条件
    expect(JSON.stringify(calls[0].where)).toContain(result.encryptedToken as string);
  });

  it('反查失败仍返回 ok:false，不写库、不 throw（请求照常落库）', async () => {
    const { prisma, calls } = makePrisma(3);
    const service = new IdentityMergeService(prisma, makeLookup({
      ok: false,
      message: '接口未返回绑定用户',
      users: [],
    }));
    const result = await service.resolveAndMerge(DID);
    expect(result.ok).toBe(false);
    expect(result.message).toBe('接口未返回绑定用户');
    expect(result.matched).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('反查抛异常被吞掉：ok:false 且无 updateMany', async () => {
    const { prisma, calls } = makePrisma(1);
    const service = new IdentityMergeService(prisma, makeLookup(successLookup, true));
    const result = await service.resolveAndMerge(DID);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('lookup boom');
    expect(calls).toHaveLength(0);
  });

  it('非 16 位 hex（32 位 uid / FZ 账号 / 中文名）不触发反查', async () => {
    const { prisma, calls } = makePrisma(1);
    const service = new IdentityMergeService(prisma, makeLookup(successLookup));
    for (const value of [UID, 'FZ4779118240', '王玉玲', 'not-a-did']) {
      const result = await service.resolve(value);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('不是 16 位 hex');
    }
    expect(calls).toHaveLength(0);
  });

  it('展示名缺失时回退 name，不生成空展示名', () => {
    expect(composeLookupUserName(successLookup.users[0])).toBe(USER);
    expect(composeLookupUserName({ accountKey: UID, userName: null, name: '王玉玲' })).toBe('王玉玲');
    expect(composeLookupUserName({ accountKey: UID, userName: null, name: null })).toBeNull();
  });

  it('WHERE 覆盖 did / 加密 token / 真人三类历史行，且保留 deviceIds 数组', () => {
    const token = 'TOKEN_BASE64_PLACEHOLDER';
    const where = buildMergeWhere(DID, token, { accountKey: UID, userName: USER });
    const json = JSON.stringify(where);
    expect(json).toContain(`"deviceKey":"${DID}"`);
    expect(json).toContain(`"deviceKey":"${DID.toLowerCase()}"`);
    expect(json).toContain(`"deviceKey":"${token}"`);
    expect(json).toContain(`"userName":"${DID}"`);
    expect(json).toContain(`"accountKey":"${DID}"`);
    expect(json).toContain(`"accountKey":"${UID}"`);
    expect(json).toContain(`"userName":"${USER}"`);
    // 只更新身份列，deviceIds 不在 data 中（数组原样保留）
    expect(JSON.stringify(where)).not.toContain('"data"');
  });

  it('TTL 缓存：同一 did 只反查一次；重试 mutation 强制刷新', async () => {
    const { prisma } = makePrisma(1);
    let lookups = 0;
    const lookup = {
      lookupAuto: async () => {
        lookups += 1;
        return successLookup;
      },
    } as never;
    const service = new IdentityMergeService(prisma, lookup);
    await service.resolve(DID);
    await service.resolve(DID);
    expect(lookups).toBe(1);
    await service.resolveAndMerge(DID);
    expect(lookups).toBe(2);
  });

  it('v0.10.3 失败结果不缓存：连续两次失败会各打一次外部接口', async () => {
    const { prisma } = makePrisma(0);
    let lookups = 0;
    const lookup = {
      lookupAuto: async () => {
        lookups += 1;
        return { ok: false, users: [], message: '外部接口 502' };
      },
    } as never;
    const service = new IdentityMergeService(prisma, lookup);
    const first = await service.resolve(DID);
    const second = await service.resolve(DID);
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    // 旧实现有 1min 负缓存，这里只会是 1；修复后必须为 2
    expect(lookups).toBe(2);
  });

  it('v0.10.3 成功结果缓存 14 天：过期后重新反查', async () => {
    const { prisma } = makePrisma(1);
    let lookups = 0;
    const lookup = {
      lookupAuto: async () => {
        lookups += 1;
        return successLookup;
      },
    } as never;
    const service = new IdentityMergeService(prisma, lookup);
    await service.resolve(DID);
    // 拨到 13 天：仍命中缓存
    const base = Date.now();
    const spy = vi.spyOn(Date, 'now');
    spy.mockReturnValue(base + 13 * 24 * 3600_000);
    await service.resolve(DID);
    expect(lookups).toBe(1);
    // 拨到 15 天：过期，重新反查
    spy.mockReturnValue(base + 15 * 24 * 3600_000);
    await service.resolve(DID);
    expect(lookups).toBe(2);
    spy.mockRestore();
  });

  it('同一 did + 真人每次重归集（v0.11.2：后到的行也能补上真人）', async () => {
    const { prisma, calls } = makePrisma(2);
    const service = new IdentityMergeService(prisma, makeLookup(successLookup));
    const resolution = await service.resolve(DID);
    // 不再用一次性标记：每次成功反查都重跑 updateMany，
    // 让"先失败、后成功"到达的行也能被补上真人身份。
    expect(await service.mergeHistory(DID, resolution)).toBe(2);
    expect(await service.mergeHistory(DID, resolution)).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('mergeHistory 在 identity.ok=false 时直接跳过', async () => {
    const { prisma, calls } = makePrisma(5);
    const service = new IdentityMergeService(prisma, makeLookup(successLookup));
    const failed: DeviceIdentityResolution = {
      ok: false,
      message: '未绑定',
      deviceId: DID,
      accountKey: null,
      userName: null,
      encryptedToken: null,
    };
    expect(await service.mergeHistory(DID, failed)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
