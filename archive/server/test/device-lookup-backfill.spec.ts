import { describe, expect, it } from 'vitest';
import { extractPendingDeviceId, DeviceLookupBackfillService } from '../src/traffic/device-lookup-backfill.service';

const DID_A = 'a1b2c3d4e5f60718';
const DID_B = '0123456789abcdef';
const LONG_UID = '0123456789abcdef0123456789abcdef';

describe('extractPendingDeviceId — 待识别设备号提取（纯函数）', () => {
  it('从 deviceIds JSON 数组提取首个 16 位 hex', () => {
    expect(extractPendingDeviceId(JSON.stringify([DID_A, DID_B]))).toBe(DID_A.toUpperCase());
  });

  it('跳过长 uid，只认短设备号', () => {
    expect(extractPendingDeviceId(JSON.stringify([LONG_UID]))).toBeNull();
    expect(extractPendingDeviceId(JSON.stringify([LONG_UID, DID_A]))).toBe(DID_A.toUpperCase());
  });

  it('大小写归一为大写', () => {
    expect(extractPendingDeviceId(JSON.stringify(['abcdef0123456789']))).toBe('ABCDEF0123456789');
  });

  it('非法 JSON 按逗号兜底，去掉引号/括号', () => {
    expect(extractPendingDeviceId(`["${DID_A}", "${DID_B}"]`)).toBe(DID_A.toUpperCase());
  });

  it('空值 / 非数组 / 无短号返回 null', () => {
    expect(extractPendingDeviceId(null)).toBeNull();
    expect(extractPendingDeviceId('{}')).toBeNull();
    expect(extractPendingDeviceId(JSON.stringify(['not-a-device']))).toBeNull();
  });
});

describe('DeviceLookupBackfillService.runOnce — 批量补反查', () => {
  function makeService(rows: Array<Record<string, unknown>>, resolveOk: boolean) {
    const found: string[] = [];
    const merged: string[] = [];
    const prisma = {
      trafficLog: {
        findMany: async () => rows,
      },
    };
    const identityMerge = {
      resolve: async (did: string) => {
        found.push(did);
        return {
          ok: resolveOk,
          deviceId: did,
          accountKey: resolveOk ? 'real-uid-1' : null,
          userName: resolveOk ? '张三' : null,
          encryptedToken: null,
          message: resolveOk ? null : '反查失败',
        };
      },
      mergeHistory: async (did: string) => {
        merged.push(did);
        return 3;
      },
    };
    // 绕过构造函数直接注入测试替身
    const svc = new DeviceLookupBackfillService(
      prisma as never,
      identityMerge as never,
    );
    return { svc, found, merged };
  }

  const pending = (did: string) => ({ deviceIds: JSON.stringify([did]), userName: did, accountKey: null });
  const identified = (did: string) => ({ deviceIds: JSON.stringify([did]), userName: '张三', accountKey: 'real-uid-1' });

  it('补反查待识别记录并归集历史', async () => {
    const { svc, found, merged } = makeService([pending(DID_A), pending(DID_B)], true);
    const n = await svc.runOnce();
    expect(n).toBe(2);
    expect(found.sort()).toEqual([DID_A.toUpperCase(), DID_B.toUpperCase()].sort());
    expect(merged.sort()).toEqual(found.sort());
  });

  it('跳过已识别记录（accountKey 是真实 uid）', async () => {
    const { svc, found } = makeService([identified(DID_A), pending(DID_B)], true);
    const n = await svc.runOnce();
    expect(n).toBe(1);
    expect(found).toEqual([DID_B.toUpperCase()]);
  });

  it('反查失败不归集，返回 0（下轮自动重试）', async () => {
    const { svc, merged } = makeService([pending(DID_A)], false);
    const n = await svc.runOnce();
    expect(n).toBe(0);
    expect(merged).toEqual([]);
  });

  it('同一设备号去重，只反查一次', async () => {
    const { svc, found } = makeService([pending(DID_A), pending(DID_A), pending(DID_A)], true);
    const n = await svc.runOnce();
    expect(n).toBe(1);
    expect(found).toEqual([DID_A.toUpperCase()]);
  });

  it('扫描失败返回 0 不抛错（不影响服务）', async () => {
    const prisma = { trafficLog: { findMany: async () => { throw new Error('db down'); } } };
    const svc = new DeviceLookupBackfillService(
      prisma as never,
      { resolve: async () => ({ ok: false }), mergeHistory: async () => 0 } as never,
    );
    await expect(svc.runOnce()).resolves.toBe(0);
  });
});
