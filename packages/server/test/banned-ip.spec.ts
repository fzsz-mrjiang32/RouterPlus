import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BannedIpService } from '../src/traffic/banned-ip.service';

interface FakeRow {
  ip: string;
  expiresAt: Date | null;
}

function makeService(rows: FakeRow[]): { service: BannedIpService; deleteMany: ReturnType<typeof vi.fn> } {
  const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const prisma = {
    bannedIp: {
      findMany: vi.fn().mockResolvedValue(rows),
      deleteMany,
      upsert: vi.fn(),
    },
  };
  return { service: new BannedIpService(prisma as never), deleteMany };
}

describe('BannedIpService.isBanned', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('未命中返回 false', async () => {
    const { service } = makeService([]);
    expect(await service.isBanned('1.2.3.4')).toBe(false);
  });

  it('永久封禁命中', async () => {
    const { service } = makeService([{ ip: '1.2.3.4', expiresAt: null }]);
    expect(await service.isBanned('1.2.3.4')).toBe(true);
  });

  it('expiresAt 未到仍然封禁', async () => {
    const future = new Date(Date.now() + 60_000);
    const { service } = makeService([{ ip: '1.2.3.4', expiresAt: future }]);
    expect(await service.isBanned('1.2.3.4')).toBe(true);
  });

  it('expiresAt 已过期视为未封禁，并触发延迟清理', async () => {
    const past = new Date(Date.now() - 1000);
    const { service, deleteMany } = makeService([{ ip: '1.2.3.4', expiresAt: past }]);
    expect(await service.isBanned('::ffff:1.2.3.4')).toBe(false);
    expect(deleteMany).toHaveBeenCalled();
  });

  it('空 IP 直接返回 false，不查库', async () => {
    const { service } = makeService([{ ip: '', expiresAt: null }]);
    expect(await service.isBanned(null)).toBe(false);
    expect(await service.isBanned('  ')).toBe(false);
  });
});
