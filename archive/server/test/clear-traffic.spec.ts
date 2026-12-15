import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  normalizeClearMode,
  TrafficService,
  type ClearTrafficCommand,
} from '../src/traffic/traffic.service';

interface FakePrisma {
  trafficLog: {
    count: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
}

function makeService(): { service: TrafficService; db: FakePrisma } {
  const db: FakePrisma = {
    trafficLog: {
      count: vi.fn().mockResolvedValue(7),
      deleteMany: vi.fn().mockResolvedValue({ count: 7 }),
      updateMany: vi.fn().mockResolvedValue({ count: 5 }),
    },
  };
  // TrafficService 的 protocol 只在 record() 里用，清空/导出路径不触碰
  const service = new TrafficService(db as unknown as PrismaService, {} as never, {} as never, {} as never);
  return { service, db };
}

describe('normalizeClearMode', () => {
  it('delete / delete_records 都归一化为 delete，clear_body 保留', () => {
    expect(normalizeClearMode('delete')).toBe('delete');
    expect(normalizeClearMode('DELETE_RECORDS')).toBe('delete');
    expect(normalizeClearMode('clear_body')).toBe('clear_body');
  });

  it('未知模式拒绝', () => {
    expect(() => normalizeClearMode('truncate')).toThrow();
    expect(() => normalizeClearMode('')).toThrow();
  });
});

describe('TrafficService.clear 两模式', () => {
  it('delete + all：物理删除全部记录', async () => {
    const { service, db } = makeService();
    const result = await service.clear({ mode: 'delete', all: true });
    expect(result).toEqual({ count: 7, mode: 'delete' });
    expect(db.trafficLog.deleteMany).toHaveBeenCalledWith({ where: {} });
    expect(db.trafficLog.updateMany).not.toHaveBeenCalled();
  });

  it('delete + before：只删除该时间点之前的记录', async () => {
    const { service, db } = makeService();
    const before = new Date('2026-12-01T00:00:00.000Z');
    await service.clear({ mode: 'delete_records', before });
    expect(db.trafficLog.deleteMany).toHaveBeenCalledWith({ where: { ts: { lt: before } } });
  });

  it('clear_body + before：仅清空响应体，保留头/状态/耗时', async () => {
    const { service, db } = makeService();
    const before = new Date('2026-12-01T00:00:00.000Z');
    const result = await service.clear({ mode: 'clear_body', before });
    expect(result).toEqual({ count: 5, mode: 'clear_body' });
    expect(db.trafficLog.updateMany).toHaveBeenCalledWith({
      where: { ts: { lt: before }, respBody: { not: null } },
      data: { respBody: null },
    });
    expect(db.trafficLog.deleteMany).not.toHaveBeenCalled();
  });

  it('既没 all 也没 before 时拒绝，避免误删全表', async () => {
    const { service, db } = makeService();
    await expect(service.clear({ mode: 'delete' })).rejects.toThrow();
    expect(db.trafficLog.deleteMany).not.toHaveBeenCalled();
  });

  it('非法 before 时间点拒绝', async () => {
    const { service } = makeService();
    await expect(service.clear({ mode: 'clear_body', before: 'not-a-date' as unknown as Date })).rejects.toThrow();
  });
});

describe('TrafficService.countToClear 影响条数预查询', () => {
  it('delete 统计范围内全部记录', async () => {
    const { service, db } = makeService();
    const before = new Date('2026-12-01T00:00:00.000Z');
    const command: ClearTrafficCommand = { mode: 'delete', before };
    expect(await service.countToClear(command)).toBe(7);
    expect(db.trafficLog.count).toHaveBeenCalledWith({ where: { ts: { lt: before } } });
  });

  it('clear_body 只统计有响应体的记录', async () => {
    const { service, db } = makeService();
    const command: ClearTrafficCommand = { mode: 'clear_body', all: true };
    expect(await service.countToClear(command)).toBe(7);
    expect(db.trafficLog.count).toHaveBeenCalledWith({ where: { respBody: { not: null } } });
  });
});
