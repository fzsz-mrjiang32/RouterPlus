import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTrafficWhere, parseStatusPattern, TrafficService } from '../src/traffic/traffic.service';
import { BannedIpService } from '../src/traffic/banned-ip.service';
import { IpBatchResolver } from '../src/graphql/ip-batch.resolver';
import { SessionsResolver } from '../src/graphql/sessions.resolver';
import { KickResolver } from '../src/graphql/kick.resolver';

/* ------------------------------ F9.4 statusPattern ------------------------------ */

describe('F9.4 parseStatusPattern', () => {
  const valid: Array<[string, { gte: number; lt: number }]> = [
    ['5xx', { gte: 500, lt: 600 }],
    ['2xx', { gte: 200, lt: 300 }],
    ['500-599', { gte: 500, lt: 600 }],
    [' 5XX ', { gte: 500, lt: 600 }],
  ];
  it.each(valid)('合法语法 %s → 范围', (raw, expected) => {
    expect(parseStatusPattern(raw)).toEqual(expected);
  });

  it.each(['5x', '0xx', '600-500', 'abc', '500-6000', '', '   ', '5x-6xx'])(
    '非法语法 %s → null（调用方忽略该条件）',
    (raw) => {
      expect(parseStatusPattern(raw)).toBeNull();
    },
  );

  it('非字符串输入 → null', () => {
    expect(parseStatusPattern(null)).toBeNull();
    expect(parseStatusPattern(undefined)).toBeNull();
  });
});

describe('F9.4 buildTrafficWhere', () => {
  it('statusPattern 转 Prisma 范围条件', () => {
    expect(buildTrafficWhere({ statusPattern: '5xx' }).status).toEqual({ gte: 500, lt: 600 });
    expect(buildTrafficWhere({ statusPattern: '500-599' }).status).toEqual({ gte: 500, lt: 600 });
  });

  it('非法 pattern 回落到精确 status', () => {
    expect(buildTrafficWhere({ statusPattern: 'abc', status: 404 }).status).toBe(404);
  });

  it('勾选字段映射为 OR contains（展示名 → 落库列）', () => {
    const where = buildTrafficWhere({
      fuzzyFields: ['path', 'userName', 'sourceIp', 'ipLocation', 'bogus'],
      fuzzyText: ' foo ',
    });
    expect(where.AND).toEqual([
      {
        OR: [
          { path: { contains: 'foo' } },
          { userName: { contains: 'foo' } },
          { clientIp: { contains: 'foo' } },
          { clientIpGeo: { contains: 'foo' } },
        ],
      },
    ]);
  });

  it('空文本 / 无有效字段时不生成模糊条件', () => {
    expect(buildTrafficWhere({ fuzzyFields: ['path'], fuzzyText: '  ' }).AND).toBeUndefined();
    expect(buildTrafficWhere({ fuzzyFields: [], fuzzyText: 'x' }).AND).toBeUndefined();
    expect(buildTrafficWhere({ fuzzyFields: ['bogus'], fuzzyText: 'x' }).AND).toBeUndefined();
  });

  it('模糊条件与 banned=hide 的 OR 共存、互不覆盖', () => {
    const where = buildTrafficWhere({ banned: 'hide', fuzzyFields: ['reqBody'], fuzzyText: 'x' });
    expect(where.OR).toEqual([{ note: null }, { NOT: { note: 'ip_banned' } }]);
    expect(where.AND).toEqual([{ OR: [{ reqBody: { contains: 'x' } }] }]);
  });

  it('deviceKeys 去重后转 in 过滤', () => {
    expect(buildTrafficWhere({ deviceKeys: ['a', 'b', 'a'] }).deviceKey).toEqual({ in: ['a', 'b'] });
  });
});

/* ------------------------------ F9.3 999 → blocked ------------------------------ */

describe('F9.3 stats 状态码分桶', () => {
  afterEach(() => vi.useRealTimers());

  function makeLog(status: number): Record<string, unknown> {
    return {
      ts: new Date('2026-12-05T12:00:00Z'),
      matchedRuleId: null,
      durationMs: 10,
      status,
      path: '/x',
    };
  }

  function makeService(logs: Record<string, unknown>[]): TrafficService {
    const prisma = { trafficLog: { findMany: vi.fn().mockResolvedValue(logs) } };
    return new TrafficService(prisma as never, {} as never, {} as never, {} as never);
  }

  it('999 进 sBlocked、不进 s5xx，且不计入错误率', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T12:30:00Z'));
    const service = makeService([makeLog(200), makeLog(200), makeLog(500), makeLog(999)]);

    const s = await service.stats(24, 2);
    expect(s.statusBuckets).toEqual({ s2xx: 2, s3xx: 0, s4xx: 0, s5xx: 1, sBlocked: 1 });
    // 分母排除 999：1 个错误 / 3 个有效样本
    expect(s.errorRate).toBeCloseTo(1 / 3, 4);
    expect(s.errorRateReady).toBe(true);
  });

  it('全是 999 时错误率样本不足', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T12:30:00Z'));
    const service = makeService([makeLog(999)]);

    const s = await service.stats(24, 2);
    expect(s.statusBuckets.sBlocked).toBe(1);
    expect(s.errorRate).toBe(0);
    expect(s.errorRateReady).toBe(false);
  });
});

/* ------------------------------ F9.2 IP 批量 ------------------------------ */

describe('F9.2 IP 批量接口', () => {
  function makeResolver() {
    const bannedIps = {
      protectedIps: vi.fn().mockResolvedValue(['127.0.0.1']),
      ban: vi.fn().mockResolvedValue({}),
      unban: vi.fn().mockResolvedValue(true),
      invalidate: vi.fn(),
    };
    const ipMeta = {
      isWhitelisted: vi.fn().mockResolvedValue(false),
      tagIps: vi.fn().mockResolvedValue(2),
      setWhitelist: vi.fn().mockResolvedValue(2),
    };
    const appConfig = { get: vi.fn().mockResolvedValue({ bannedDefaultMethod: 'drop' }) };
    const audit = { record: vi.fn() };
    const resolver = new IpBatchResolver(
      bannedIps as never,
      ipMeta as never,
      appConfig as never,
      audit as never,
    );
    return { resolver, bannedIps, ipMeta, audit };
  }

  it('banIps 归一化 IP、按指定方式封禁并审计', async () => {
    const { resolver, bannedIps, audit } = makeResolver();
    expect(await resolver.banIps(['1.2.3.4', ' ::ffff:5.6.7.8 '], 'status403')).toEqual({ count: 2 });
    expect(bannedIps.ban).toHaveBeenCalledTimes(2);
    expect(bannedIps.ban).toHaveBeenCalledWith('1.2.3.4', '批量封禁', null, ['127.0.0.1'], 'status403');
    expect(bannedIps.ban).toHaveBeenCalledWith('5.6.7.8', '批量封禁', null, ['127.0.0.1'], 'status403');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'ip.banBatch' }));
  });

  it('banIps 跳过受保护 IP 与白名单 IP', async () => {
    const { resolver, bannedIps, ipMeta } = makeResolver();
    ipMeta.isWhitelisted.mockImplementation(async (ip: string) => ip === '5.6.7.8');
    expect(await resolver.banIps(['127.0.0.1', '5.6.7.8', '1.2.3.4'], 'drop')).toEqual({ count: 1 });
    expect(bannedIps.ban).toHaveBeenCalledTimes(1);
    expect(bannedIps.ban).toHaveBeenCalledWith('1.2.3.4', '批量封禁', null, ['127.0.0.1'], 'drop');
  });

  it('unbanIps / tagIps / whitelistIps 基本行为与审计', async () => {
    const { resolver, bannedIps, ipMeta, audit } = makeResolver();
    expect(await resolver.unbanIps(['1.2.3.4'])).toEqual({ count: 1 });
    expect(await resolver.tagIps(['1.2.3.4'], '可疑')).toEqual({ count: 2 });
    expect(ipMeta.tagIps).toHaveBeenCalledWith(['1.2.3.4'], '可疑');
    expect(await resolver.whitelistIps(['1.2.3.4'], true)).toEqual({ count: 2 });
    expect(bannedIps.invalidate).toHaveBeenCalled();
    expect(audit.record.mock.calls.map((c) => c[0].action)).toEqual([
      'ip.unbanBatch',
      'ip.tagBatch',
      'ip.whitelistBatch',
    ]);
  });

  it('白名单 IP 命中封禁表时也放行', async () => {
    const prisma = {
      bannedIp: {
        findMany: vi.fn().mockResolvedValue([{ ip: '1.2.3.4', expiresAt: null, method: 'drop' }]),
        deleteMany: vi.fn(),
      },
      ipMeta: { findMany: vi.fn().mockResolvedValue([{ ip: '1.2.3.4', whitelisted: true }]) },
    };
    const service = new BannedIpService(prisma as never);
    expect(await service.isBanned('1.2.3.4')).toBe(false);
  });
});

/* ------------------------------ F9.1 会话批量 ------------------------------ */

describe('F9.1 会话批量接口', () => {
  function makeResolver() {
    const sessionsService = {
      findByIds: vi.fn().mockResolvedValue([
        { id: 's1', deviceKey: 'd1' },
        { id: 's2', deviceKey: null },
      ]),
    };
    const bannedService = { banMany: vi.fn().mockResolvedValue(1) };
    const bannedIps = { protectedIps: vi.fn().mockResolvedValue(['127.0.0.1']), ban: vi.fn() };
    const ipMeta = { isWhitelisted: vi.fn().mockResolvedValue(false) };
    const traffic = { exportResponses: vi.fn().mockResolvedValue('{"count":1}') };
    const prisma = { trafficLog: { findMany: vi.fn().mockResolvedValue([{ clientIp: '1.1.1.1' }]) } };
    // v0.10.0：封禁范围默认 user（只封设备不封 IP）；测试可覆盖为 userAndIp 验证封 IP 路径
    const appConfig = { get: vi.fn().mockResolvedValue({ banScope: 'userAndIp' }) };
    const audit = { record: vi.fn() };
    const resolver = new SessionsResolver(
      sessionsService as never,
      bannedService as never,
      bannedIps as never,
      ipMeta as never,
      traffic as never,
      prisma as never,
      appConfig as never,
      audit as never,
    );
    return { resolver, sessionsService, bannedService, bannedIps, ipMeta, traffic, prisma, appConfig, audit };
  }

  it('exportSessionsResponses 按会话 deviceKey 导出并审计', async () => {
    const { resolver, traffic, audit } = makeResolver();
    expect(await resolver.exportSessionsResponses(['s1', 's2'])).toEqual({ json: '{"count":1}' });
    expect(traffic.exportResponses).toHaveBeenCalledWith({ deviceKeys: ['d1'], banned: 'all', limit: 500 });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'session.exportResponsesBatch' }),
    );
  });

  it('无可导出设备时返回空 JSON，不导出全库', async () => {
    const { resolver, sessionsService, traffic } = makeResolver();
    sessionsService.findByIds.mockResolvedValueOnce([{ id: 's2', deviceKey: null }]);
    const result = await resolver.exportSessionsResponses(['s2']);
    expect(traffic.exportResponses).not.toHaveBeenCalled();
    expect(JSON.parse(result.json).count).toBe(0);
  });

  it('banSessionDevices 封禁设备与关联 IP，跳过受保护 IP 并审计', async () => {
    const { resolver, bannedService, bannedIps, prisma, audit } = makeResolver();
    prisma.trafficLog.findMany.mockResolvedValueOnce([
      { clientIp: '1.1.1.1' },
      { clientIp: '127.0.0.1' },
    ]);
    expect(await resolver.banSessionDevices(['s1', 's2'], 'spam')).toEqual({ count: 2 });
    expect(bannedService.banMany).toHaveBeenCalledWith(['d1'], 'spam');
    expect(bannedIps.ban).toHaveBeenCalledTimes(1);
    expect(bannedIps.ban).toHaveBeenCalledWith('1.1.1.1', 'spam', null, ['127.0.0.1'], 'drop');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'session.banDevicesBatch' }),
    );
  });

  it('banSessionDevices 默认 user 范围只封设备、绝不封 IP（v0.10.0）', async () => {
    const { resolver, appConfig, bannedService, bannedIps, prisma } = makeResolver();
    appConfig.get.mockResolvedValueOnce({ banScope: 'user' });
    expect(await resolver.banSessionDevices(['s1', 's2'], 'spam')).toEqual({ count: 2 });
    expect(bannedService.banMany).toHaveBeenCalledWith(['d1'], 'spam');
    // 只封设备：IP 查询与封禁都不该发生
    expect(prisma.trafficLog.findMany).not.toHaveBeenCalled();
    expect(bannedIps.ban).not.toHaveBeenCalled();
  });

  it('kickSessions 复用 KickService 并补审计', async () => {
    const kick = { kickSessions: vi.fn().mockResolvedValue([{ id: 's1', ok: true }]) };
    const audit = { record: vi.fn() };
    const resolver = new KickResolver(kick as never, audit as never);
    expect(await resolver.kickSessions(['s1'])).toEqual([{ id: 's1', ok: true }]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'session.kickBatch' }));
  });
});
