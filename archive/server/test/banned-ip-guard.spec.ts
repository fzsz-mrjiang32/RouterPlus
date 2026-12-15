import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BannedIpService } from '../src/traffic/banned-ip.service';

describe('BannedIpService.ban（本机保护）', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  function makeService(): { service: BannedIpService; upsert: ReturnType<typeof vi.fn> } {
    const upsert = vi.fn().mockResolvedValue({ id: 'x', ip: '8.8.8.8' });
    const prisma = {
      bannedIp: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
        upsert,
      },
    };
    return { service: new BannedIpService(prisma as never), upsert };
  }

  it('封禁回环地址被拒绝且不写库', async () => {
    const { service, upsert } = makeService();
    await expect(service.ban('127.0.0.1', 'test')).rejects.toThrow();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('封禁本机内网地址被拒绝', async () => {
    const { service, upsert } = makeService();
    await expect(service.ban('192.168.1.10', 'test')).rejects.toThrow();
    await expect(service.ban('::ffff:127.0.0.1', 'test')).rejects.toThrow();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('公网 IP 正常封禁', async () => {
    const { service, upsert } = makeService();
    await expect(service.ban('8.8.8.8', 'test')).resolves.toBeTruthy();
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});
