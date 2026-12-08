import { describe, expect, it, vi } from 'vitest';
import { DeviceIdentityService } from '../src/traffic/device-identity.service';
import { TrafficResolver } from '../src/graphql/traffic.resolver';

/** F12.4：删除设备身份记录（mutation deleteDeviceIdentity 的服务层） */

function makeService(prisma: Record<string, unknown>): DeviceIdentityService {
  return new DeviceIdentityService(prisma as never);
}

describe('DeviceIdentityService.remove（F12.4 删除记录）', () => {
  it('存在 → deleteMany 命中 1 行，返回 true', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const svc = makeService({ deviceIdentity: { deleteMany } });
    await expect(svc.remove('D1')).resolves.toBe(true);
    expect(deleteMany).toHaveBeenCalledWith({ where: { deviceId: 'D1' } });
  });

  it('不存在 → 返回 false，不抛错', async () => {
    const svc = makeService({ deviceIdentity: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) } });
    await expect(svc.remove('D-none')).resolves.toBe(false);
  });

  it('空 deviceId / 空白 → 不触库返回 false', async () => {
    const deleteMany = vi.fn();
    const svc = makeService({ deviceIdentity: { deleteMany } });
    await expect(svc.remove('')).resolves.toBe(false);
    await expect(svc.remove('   ')).resolves.toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('库异常 → 上抛（resolver 层转 GraphQL 错误，审计仍会记录）', async () => {
    const svc = makeService({
      deviceIdentity: { deleteMany: vi.fn().mockRejectedValue(new Error('db down')) },
    });
    await expect(svc.remove('D1')).rejects.toThrow('db down');
  });
});

/** F12.4（QA 补充）：resolver 层——审计 device.delete 必须记录（含 ok:false 场景） */
describe('TrafficResolver.deleteDeviceIdentity（审计 device.delete）', () => {
  function makeResolver(deps: {
    remove: ReturnType<typeof vi.fn>;
    record: ReturnType<typeof vi.fn>;
  }): TrafficResolver {
    const deviceIdentityService = { remove: deps.remove };
    const audit = { record: deps.record };
    return new TrafficResolver(
      {} as never, // trafficService
      {} as never, // prisma
      {} as never, // crawler
      audit as never,
      deviceIdentityService as never,
      {} as never, // rawToken
      {} as never, // deviceLookup
    );
  }

  it('删除成功 → 返回 true，审计 action=device.delete + target=deviceId + detail.ok=true', async () => {
    const remove = vi.fn().mockResolvedValue(true);
    const record = vi.fn().mockResolvedValue(undefined);
    const resolver = makeResolver({ remove, record });
    const ctx = { req: { user: { sub: 'admin-1' } } };
    await expect(resolver.deleteDeviceIdentity('D1', ctx as never)).resolves.toBe(true);
    expect(remove).toHaveBeenCalledWith('D1');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'device.delete', target: 'D1', operator: 'admin-1', detail: { deviceId: 'D1', ok: true } }),
    );
  });

  it('记录不存在 → 返回 false，审计仍记录（ok:false），不吞审计', async () => {
    const remove = vi.fn().mockResolvedValue(false);
    const record = vi.fn().mockResolvedValue(undefined);
    const resolver = makeResolver({ remove, record });
    await expect(resolver.deleteDeviceIdentity('D-none', undefined)).resolves.toBe(false);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'device.delete', target: 'D-none', operator: 'unknown', detail: { deviceId: 'D-none', ok: false } }),
    );
  });
});
