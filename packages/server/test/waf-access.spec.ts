import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WafAccessService } from '../src/traffic/waf-access.service';

/** 构造 fake prisma / appConfig，驱动 WafAccessService 判定链单测（A.18-6 清单） */
function makeService(
  rules: Array<Record<string, unknown>>,
  trustedIps = '',
  whitelistMode: 'only' | 'exempt' = 'only',
): WafAccessService {
  const prisma = {
    wafAccessRule: {
      // 仿 prisma 行为：where.enabled 过滤（禁用规则不进快照）
      findMany: vi.fn().mockImplementation(({ where }: { where?: { enabled?: boolean } } = {}) =>
        Promise.resolve(rules.filter((r) => (where?.enabled === undefined ? true : r.enabled === where.enabled))),
      ),
      create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'new', createdAt: new Date(), updatedAt: new Date(), note: null, ...data })),
      update: vi.fn().mockImplementation(({ where, data }) => Promise.resolve({ id: where.id, note: null, createdAt: new Date(), ...data })),
      delete: vi.fn().mockResolvedValue(true),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    adminSession: {
      findMany: vi.fn().mockResolvedValue([] as Array<{ ip: string | null }>),
    },
  };
  const appConfig = { get: vi.fn().mockResolvedValue({ wafTrustedIps: trustedIps, wafWhitelistMode: whitelistMode }) };
  return new WafAccessService(prisma as never, appConfig as never);
}

const GEO_CN = { country: '中国', region: '黑龙江', city: '哈尔滨', isp: '', source: 'remote' as const };
const GEO_US = { country: 'United States', region: 'California', city: 'LA', isp: '', source: 'remote' as const };

describe('WafAccessService.evaluate：白名单优先铁律', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('同 IP 同请求白+黑双命中 → 放行（白名单优先）', async () => {
    const svc = makeService([
      { id: 'w1', list: 'whitelist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true },
      { id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true },
    ]);
    const verdict = await svc.evaluate('10.1.2.3', null);
    expect(verdict.action).toBe('allow');
  });

  it('黑名单 CIDR 命中 → block（method 透传）', async () => {
    const svc = makeService([
      { id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '203.0.113.0/24', method: 'status403', enabled: true },
    ]);
    const verdict = await svc.evaluate('203.0.113.7', null);
    expect(verdict.action).toBe('block');
    expect(verdict.action === 'block' && verdict.hit.method).toBe('status403');
  });

  it('豁免模式：白名单命中不进黑名单；黑名单命中才 block；未命中 none', async () => {
    const svc = makeService(
      [
        { id: 'w1', list: 'whitelist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true },
        { id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '11.0.0.0/8', method: 'drop', enabled: true },
      ],
      '',
      'exempt',
    );
    expect((await svc.evaluate('10.1.1.1', null)).action).toBe('allow');
    expect((await svc.evaluate('11.1.1.1', null)).action).toBe('block');
    expect((await svc.evaluate('12.1.1.1', null)).action).toBe('none');
  });

  it('仅允许模式（默认）：名单外一律拦截，私网豁免', async () => {
    const svc = makeService([
      { id: 'w1', list: 'whitelist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true },
    ]);
    expect((await svc.evaluate('10.1.1.1', null)).action).toBe('allow');
    // 名单外公网 IP：过去是 none（放行），现在是 block —— 这就是「白名单不生效」的修复
    const blocked = await svc.evaluate('12.1.1.1', null);
    expect(blocked.action).toBe('block');
    expect(blocked.action === 'block' && blocked.hit.kind).toBe('exclusive');
    // 私网 / 本机永不因白名单被拦（内网健康检查、反代回源）
    expect((await svc.evaluate('192.168.1.9', null)).action).toBe('none');
  });

  it('仅允许模式：只有中国白名单时德国 IP 被拦截', async () => {
    const svc = makeService([
      { id: 'g1', list: 'whitelist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true },
    ]);
    expect((await svc.evaluate('1.2.3.4', GEO_CN)).action).toBe('allow');
    expect((await svc.evaluate('5.6.7.8', GEO_US)).action).toBe('block');
  });

  it('v0.11.8.1：地域白名单但属地未知时 fail-open，不误拦中国 IP（前后端属地认定一致）', async () => {
    const svc = makeService([
      { id: 'g1', list: 'whitelist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true },
    ]);
    // 属地未知（查询超时/失败）不能当成「名单外」——否则属地一时没查到的中国 IP 被误拦
    expect((await svc.evaluate('59.82.83.38', null)).action).toBe('none');
    expect((await svc.evaluate('59.82.83.38', { ...GEO_CN, country: '' })).action).toBe('none');
    // 属地已知时照常判定：中国放行、美国拦截
    expect((await svc.evaluate('59.82.83.38', GEO_CN)).action).toBe('allow');
    expect((await svc.evaluate('5.6.7.8', GEO_US)).action).toBe('block');
  });

  it('国家名归一化：CN / 中国 / China 视为同一国家', async () => {
    for (const country of ['CN', '中国', 'China', 'cn']) {
      const svc = makeService([
        { id: 'g1', list: 'whitelist', kind: 'geo', country, region: '', method: 'drop', enabled: true },
      ]);
      expect((await svc.evaluate('1.2.3.4', GEO_CN)).action, country).toBe('allow');
    }
  });

  it('禁用规则不参与判定', async () => {
    const svc = makeService([
      { id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: false },
    ]);
    expect((await svc.evaluate('10.1.1.1', null)).action).toBe('none');
  });

  it('地域黑名单：国家级等值命中；地区级要求 country+region 同时等值', async () => {
    const svc = makeService([
      { id: 'g1', list: 'blacklist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true },
    ]);
    expect((await svc.evaluate('1.2.3.4', GEO_CN)).action).toBe('block');
    expect((await svc.evaluate('1.2.3.4', GEO_US)).action).toBe('none');

    const svc2 = makeService([
      { id: 'g2', list: 'blacklist', kind: 'geo', country: '中国', region: '黑龙江', method: 'drop', enabled: true },
    ]);
    expect((await svc2.evaluate('1.2.3.4', { ...GEO_CN, region: '上海' })).action).toBe('none');
    expect((await svc2.evaluate('1.2.3.4', GEO_CN)).action).toBe('block');
  });

  it('属地未知（geo=null / country 空）geo 类规则不命中、CIDR 类照常（不误伤）', async () => {
    const svc = makeService([
      { id: 'g1', list: 'blacklist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true },
      { id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '9.9.9.0/24', method: 'drop', enabled: true },
    ]);
    expect((await svc.evaluate('1.2.3.4', null)).action).toBe('none');
    expect((await svc.evaluate('1.2.3.4', { ...GEO_CN, country: '', region: '' })).action).toBe('none');
    expect((await svc.evaluate('9.9.9.9', null)).action).toBe('block');
  });

  it('白名单地域命中 → allow（跳过黑名单）', async () => {
    const svc = makeService([
      { id: 'w1', list: 'whitelist', kind: 'geo', country: '中国', region: '黑龙江', method: 'drop', enabled: true },
      { id: 'g1', list: 'blacklist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true },
    ]);
    expect((await svc.evaluate('1.2.3.4', GEO_CN)).action).toBe('allow');
  });

  it('规则表故障 fail-open：按 none 放行不 throw', async () => {
    const svc = makeService([]);
    (svc as unknown as { prisma: { wafAccessRule: { findMany: () => Promise<never> } } }).prisma.wafAccessRule.findMany =
      () => Promise.reject(new Error('db down'));
    svc.invalidate();
    expect((await svc.evaluate('10.1.1.1', null)).action).toBe('none');
  });

  it('快照失效（invalidate）后重新读取规则', async () => {
    const svc = makeService([]);
    expect((await svc.evaluate('10.0.0.1', null)).action).toBe('none');
    // 伪造规则表内容并失效快照
    (svc as unknown as { prisma: { wafAccessRule: { findMany: () => Promise<Array<Record<string, unknown>>> } } }).prisma.wafAccessRule.findMany =
      () => Promise.resolve([{ id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true }]);
    svc.invalidate();
    expect((await svc.evaluate('10.0.0.1', null)).action).toBe('block');
  });
});

describe('WafAccessService.isProtectedIp：管理员保护三源', () => {
  it('wafTrustedIps 网段命中 → 受保护（黑名单故意配入该网段仍放行）', async () => {
    const svc = makeService(
      [{ id: 'b1', list: 'blacklist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'drop', enabled: true }],
      '10.0.0.0/8',
    );
    const verdict = await svc.evaluate('10.6.6.6', null);
    expect(verdict.action).toBe('block'); // 引擎本身仍判定 block，豁免由中间件的 isProtectedIp 决定
    expect(await svc.isProtectedIp('10.6.6.6')).toBe(true);
  });

  it('活跃管理会话 IP → 受保护', async () => {
    const svc = makeService([]);
    (svc as unknown as { prisma: { adminSession: { findMany: () => Promise<Array<{ ip: string | null }>> } } }).prisma.adminSession.findMany =
      () => Promise.resolve([{ ip: '198.51.100.7' }]);
    expect(await svc.isProtectedIp('198.51.100.7')).toBe(true);
    expect(await svc.isProtectedIp('198.51.100.8')).toBe(false);
  });

  it('本机回环 → 受保护', async () => {
    const svc = makeService([]);
    expect(await svc.isProtectedIp('127.0.0.1')).toBe(true);
  });

  it('普通公网 IP（不在任何保护源）→ 不受保护', async () => {
    const svc = makeService([]);
    expect(await svc.isProtectedIp('203.0.113.99')).toBe(false);
  });
});

describe('WafAccessService.importRules：导入去重与 skipped', () => {
  it('混合合法/非法行：合法入库、非法 skipped 不中断', async () => {
    const svc = makeService([]);
    const created: Array<Record<string, unknown>> = [];
    (svc as unknown as { prisma: { wafAccessRule: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } } }).prisma.wafAccessRule.create =
      (args) => {
        created.push(args.data);
        return Promise.resolve(args.data);
      };
    const result = await svc.importRules('blacklist', 'cidr', ['10.0.0.0/8', 'bad-cidr', '192.168.0.0/16', '']);
    expect(result.imported).toBe(2);
    expect(result.skipped).toEqual(['bad-cidr']);
    expect(created.map((c) => c.pattern)).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
  });

  it('同内容去重：第二次出现计入 skipped', async () => {
    const svc = makeService([]);
    const created: Array<Record<string, unknown>> = [];
    (svc as unknown as { prisma: { wafAccessRule: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } } }).prisma.wafAccessRule.create =
      (args) => {
        created.push(args.data);
        return Promise.resolve(args.data);
      };
    const result = await svc.importRules('blacklist', 'cidr', ['10.0.0.0/8', '10.0.0.0/8']);
    expect(result.imported).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(created).toHaveLength(1);
  });

  it('地域导入：`国家/地区` 解析到 country/region 两列', async () => {
    const svc = makeService([]);
    const created: Array<Record<string, unknown>> = [];
    (svc as unknown as { prisma: { wafAccessRule: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } } }).prisma.wafAccessRule.create =
      (args) => {
        created.push(args.data);
        return Promise.resolve(args.data);
      };
    const result = await svc.importRules('whitelist', 'geo', ['中国/黑龙江', 'Singapore', '非法/地区/行']);
    expect(result.imported).toBe(2);
    expect(created[0]).toMatchObject({ country: '中国', region: '黑龙江' });
    expect(created[1]).toMatchObject({ country: 'Singapore', region: '' });
  });
});

describe('WafAccessService CRUD 校验', () => {
  it('CIDR 格式非法 create 抛错（400 语义）', async () => {
    const svc = makeService([]);
    await expect(svc.create({ list: 'blacklist', kind: 'cidr', pattern: 'not-cidr' })).rejects.toThrow();
  });

  it('host 位归一后落库（10.0.0.1/8 → 10.0.0.0/8）', async () => {
    const svc = makeService([]);
    let stored: Record<string, unknown> | null = null;
    (svc as unknown as { prisma: { wafAccessRule: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } } }).prisma.wafAccessRule.create =
      (args) => {
        stored = args.data;
        return Promise.resolve(args.data);
      };
    await svc.create({ list: 'blacklist', kind: 'cidr', pattern: '10.0.0.1/8' });
    expect((stored as Record<string, unknown> | null)?.pattern).toBe('10.0.0.0/8');
  });

  it('list/kind 枚举非法抛错；geo 缺国家抛错', async () => {
    const svc = makeService([]);
    await expect(svc.create({ list: 'middle', kind: 'cidr', pattern: '10.0.0.0/8' })).rejects.toThrow();
    await expect(svc.create({ list: 'blacklist', kind: 'domain', pattern: 'x' })).rejects.toThrow();
    await expect(svc.create({ list: 'blacklist', kind: 'geo', country: '' })).rejects.toThrow();
  });

  it('地域去重按 geoKey 口径：大小写不同也拒绝（避免快照 Map 覆盖）', async () => {
    const svc = makeService([
      { id: 'g1', list: 'blacklist', kind: 'geo', country: 'China', region: '', method: 'drop', enabled: true },
    ]);
    await expect(svc.create({ list: 'blacklist', kind: 'geo', country: 'china', region: '' })).rejects.toThrow(/已存在/);
    // 不同地区仍可正常并存
    await expect(svc.create({ list: 'blacklist', kind: 'geo', country: 'China', region: 'Beijing' })).resolves.toBeTruthy();
  });

  it('国家/地区名含 geoKey 分隔符 | 时拒绝', async () => {
    const svc = makeService([]);
    await expect(svc.create({ list: 'blacklist', kind: 'geo', country: 'A|B' })).rejects.toThrow(/\|/);
    await expect(svc.create({ list: 'blacklist', kind: 'geo', country: 'China', region: 'A|B' })).rejects.toThrow(/\|/);
  });
});
