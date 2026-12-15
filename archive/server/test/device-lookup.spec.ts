import { describe, expect, it, vi } from 'vitest';
import { DeviceLookupService, type LookupRequestLog } from '../src/traffic/device-lookup.service';

/**
 * deviceId 反查骨架（F10.27）铁律单测：
 * 仅 query 类请求 / 登录端点黑名单拒绝 / 无登录无会话动作 / 失败 ok:false 不 throw。
 * spec 用 fake fetch 断言请求日志无登录调用。
 */

function makeService(cfg: Record<string, unknown>, prisma?: Record<string, unknown>): DeviceLookupService {
  const appConfig = { get: vi.fn().mockResolvedValue(cfg) };
  return new DeviceLookupService((prisma ?? {}) as never, appConfig as never);
}

const BASE_CFG = {
  deviceLookupEnabled: true,
  deviceLookupUrl: 'https://ygk-out.example.com/api/query',
  deviceLookupParamTemplate: 'deviceId={deviceId}',
  // F12.3 协议分发：本 spec 专测既有 generic 模板逻辑；ygk 协议真对接见 ygk-lookup.spec.ts
  deviceLookupProtocol: 'generic',
  deviceLookupUserFields: '',
};

function fakeFetch(body: unknown, ok = true, status = 200): {
  fn: (url: string, init?: { method?: string; body?: string | null }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  log: LookupRequestLog[];
} {
  const log: LookupRequestLog[] = [];
  const fn = async (url: string, init?: { method?: string; body?: string | null }) => {
    log.push({ url, method: init?.method ?? 'GET', body: init?.body ?? null });
    return { ok, status, json: async () => body };
  };
  return { fn, log };
}

describe('buildRequest：登录端点黑名单', () => {
  it('正常 query 端点构造 GET 请求（模板拼 query）', () => {
    const svc = makeService(BASE_CFG);
    const req = svc.buildRequest({ deviceLookupUrl: BASE_CFG.deviceLookupUrl, deviceLookupParamTemplate: 'deviceId={deviceId}' }, 'ABC123');
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://ygk-out.example.com/api/query?deviceId=ABC123');
    expect(req.body).toBeNull();
  });

  it('URL 含 login/auth/signin/session 特征 → 直接拒绝', () => {
    const svc = makeService(BASE_CFG);
    expect(() => svc.buildRequest({ deviceLookupUrl: 'https://x.example.com/login', deviceLookupParamTemplate: 'deviceId={deviceId}' }, 'A')).toThrow(/登录/);
    expect(() => svc.buildRequest({ deviceLookupUrl: 'https://x.example.com/api/auth', deviceLookupParamTemplate: 'd' }, 'A')).toThrow();
    expect(() => svc.buildRequest({ deviceLookupUrl: 'https://x.example.com/api/signin', deviceLookupParamTemplate: 'd' }, 'A')).toThrow();
    expect(() => svc.buildRequest({ deviceLookupUrl: 'https://x.example.com/api/session', deviceLookupParamTemplate: 'd' }, 'A')).toThrow();
    expect(() => svc.buildRequest({ deviceLookupUrl: 'https://x.example.com/api/query', deviceLookupParamTemplate: 'token={deviceId}' }, 'A')).toThrow();
  });

  it('未配置 URL / 非 http(s) 协议 → 拒绝', () => {
    const svc = makeService(BASE_CFG);
    expect(() => svc.buildRequest({ deviceLookupUrl: '', deviceLookupParamTemplate: 'd' }, 'A')).toThrow();
    expect(() => svc.buildRequest({ deviceLookupUrl: 'ftp://x.example.com/q', deviceLookupParamTemplate: 'd' }, 'A')).toThrow();
  });
});

describe('lookup：仅一次 query 请求、无登录调用、失败不 throw', () => {
  it('成功路径：仅一次外部请求，URL 非登录端点，无凭据头', async () => {
    const svc = makeService(BASE_CFG);
    const { fn, log } = fakeFetch({ data: { list: [{ userName: '张三', accountKey: 'acc_1' }] } });
    const result = await svc.lookup('ABC123', fn as never);
    expect(result.ok).toBe(true);
    expect(result.users).toEqual([{ userName: '张三', accountKey: 'acc_1' }]);
    expect(log).toHaveLength(1);
    expect(log[0].url).not.toMatch(/login|auth|signin|session/i);
    expect(svc.lastRequestLog?.method).toBe('GET');
  });

  it('字段映射可配置（usersPath/userName/accountKey）', async () => {
    const svc = makeService({
      ...BASE_CFG,
      deviceLookupUserFields: JSON.stringify({ usersPath: 'result.users', userName: 'nick', accountKey: 'uid' }),
    });
    const { fn } = fakeFetch({ result: { users: [{ nick: '李四', uid: 'u9' }] } });
    const result = await svc.lookup('D1', fn as never);
    expect(result.ok).toBe(true);
    expect(result.users[0]).toEqual({ userName: '李四', accountKey: 'u9' });
  });

  it('非 2xx / 网络异常 / 非 JSON → ok:false，不 throw', async () => {
    const svc = makeService(BASE_CFG);
    const bad = fakeFetch({}, false, 503);
    const r1 = await svc.lookup('A', bad.fn as never);
    expect(r1.ok).toBe(false);
    expect(r1.message).toContain('503');
    const errFn = async () => {
      throw new Error('network down');
    };
    const r2 = await svc.lookup('A', errFn as never);
    expect(r2.ok).toBe(false);
    const jsonFn = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } });
    const r3 = await svc.lookup('A', jsonFn as never);
    expect(r3.ok).toBe(false);
  });

  it('未启用（deviceLookupEnabled=false）→ ok:false 不发请求', async () => {
    const svc = makeService({ ...BASE_CFG, deviceLookupEnabled: false });
    const { fn, log } = fakeFetch({});
    const r = await svc.lookup('A', fn as never);
    expect(r.ok).toBe(false);
    expect(log).toHaveLength(0);
  });

  it('URL 已过黑名单时 lookup 也拒绝（不发起任何请求）', async () => {
    const svc = makeService({ ...BASE_CFG, deviceLookupUrl: 'https://x.example.com/login' });
    const { fn, log } = fakeFetch({});
    const r = await svc.lookup('A', fn as never);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('登录');
    expect(log).toHaveLength(0);
  });

  it('空 deviceId → ok:false 不发请求', async () => {
    const svc = makeService(BASE_CFG);
    const { fn, log } = fakeFetch({});
    const r = await svc.lookup('  ', fn as never);
    expect(r.ok).toBe(false);
    expect(log).toHaveLength(0);
  });
});

describe('bindUsers：合并去重上限 20', () => {
  it('合并去重（accountKey 为键）+ 上限 20 FIFO', async () => {
    const existing = {
      deviceId: 'D1',
      hitCount: 3,
      ips: '["1.1.1.1"]',
      users: JSON.stringify(
        Array.from({ length: 20 }, (_, i) => ({ accountKey: `old_${i}`, userName: `u${i}`, firstAt: '2026-01-01', lastAt: `2026-01-02T00:00:${String(i).padStart(2, '0')}Z` })),
      ),
      lastGeo: '',
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    };
    let updated: unknown = null;
    const prisma = {
      deviceIdentity: {
        findUnique: async () => existing,
        update: async ({ data }: { data: { users: string } }) => {
          updated = JSON.parse(data.users);
          return existing;
        },
        create: async () => existing,
      },
    };
    const svc = makeService(BASE_CFG, prisma);
    const result = await svc.bindUsers('D1', [{ userName: '新人', accountKey: 'new_1' }]);
    expect(result.ok).toBe(true);
    const users = (updated as Array<{ accountKey: string }>) ?? [];
    expect(users).toHaveLength(20);
    expect(users[0].accountKey).toBe('new_1');
    expect(users.find((u) => u.accountKey === 'old_0')).toBeUndefined(); // 最旧被 FIFO 淘汰
  });

  it('deviceIdentity 行不存在 → create 新行', async () => {
    let created: unknown = null;
    const prisma = {
      deviceIdentity: {
        findUnique: async () => null,
        update: async () => ({}),
        create: async ({ data }: { data: Record<string, unknown> }) => {
          created = data;
          return data;
        },
      },
    };
    const svc = makeService(BASE_CFG, prisma);
    const result = await svc.bindUsers('D2', [{ userName: '甲', accountKey: 'acc' }]);
    expect(result.ok).toBe(true);
    expect((created as { deviceId: string }).deviceId).toBe('D2');
  });

  it('库异常 → ok:false 不 throw', async () => {
    const prisma = {
      deviceIdentity: {
        findUnique: async () => {
          throw new Error('db down');
        },
      },
    };
    const svc = makeService(BASE_CFG, prisma);
    const r = await svc.bindUsers('D3', [{ userName: 'x', accountKey: 'y' }]);
    expect(r.ok).toBe(false);
  });

  it('空 users → ok:false 不写库', async () => {
    let touched = false;
    const prisma = {
      deviceIdentity: {
        findUnique: async () => null,
        create: async () => {
          touched = true;
          return {};
        },
      },
    };
    const svc = makeService(BASE_CFG, prisma);
    expect((await svc.bindUsers('D4', [])).ok).toBe(false);
    expect((await svc.bindUsers('', [{ accountKey: 'a' }])).ok).toBe(false);
    expect(touched).toBe(false);
  });
});
