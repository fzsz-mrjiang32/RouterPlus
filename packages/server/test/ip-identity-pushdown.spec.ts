import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import { IpIdentityService } from '../src/traffic/ip-identity.service';

/**
 * v0.10.3 回归：多维反查「时好时坏」。
 *
 * 历史 bug：先按 count desc 取前 N 个 IP（SQL take），**之后**才在内存里
 * 做关键字/封禁/地域/绑定过滤。目标 IP 请求量排在 N 名之外就被 take 截掉，
 * 表现为「有时搜得到、有时搜不到」。
 *
 * 修复：把可下推的筛选放进 groupBy 的 where，让 take 截断的是「已过滤」结果集。
 * 这里断言下推条件确实出现在 groupBy 的 where 里。
 */

function makeService() {
  const groupBy = vi.fn().mockResolvedValue([]);
  const prisma = {
    trafficLog: { groupBy, findMany: vi.fn().mockResolvedValue([]) },
    bannedIp: { findMany: vi.fn().mockResolvedValue([{ ip: '1.1.1.1' }]) },
  } as unknown as PrismaService;
  const ipMeta = { mapFor: vi.fn().mockResolvedValue(new Map()) };
  const svc = new IpIdentityService(prisma, ipMeta as never);
  return { svc, groupBy };
}

function whereOf(groupBy: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const arg = groupBy.mock.calls[0][0] as { where: Record<string, unknown> };
  return arg.where;
}

describe('IpIdentityService 聚合筛选下推（v0.10.3）', () => {
  it('IP 关键字下推到 SQL（contains），不再只靠内存过滤', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h', filter: { ip: '8.8' } });
    const where = whereOf(groupBy);
    const and = where.AND as Record<string, unknown>[];
    expect(and.some((c) => JSON.stringify(c).includes('"contains":"8.8"'))).toBe(true);
  });

  it('「只看已封禁」下推为 clientIp in [封禁列表]', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h', filter: { banned: true } });
    const where = whereOf(groupBy);
    const and = where.AND as Record<string, unknown>[];
    const hit = and.find((c) => JSON.stringify(c).includes('"in":["1.1.1.1"]'));
    expect(hit).toBeTruthy();
  });

  it('地域多选下推为 clientIpGeo startsWith', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h', filter: { countries: ['China'] } });
    const where = whereOf(groupBy);
    const and = where.AND as Record<string, unknown>[];
    expect(and.some((c) => JSON.stringify(c).includes('"startsWith":"China"'))).toBe(true);
  });

  it('地域 + 地区叠加为「国家 地区」前缀', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h', filter: { countries: ['China'], region: 'Heilongjiang' } });
    const where = whereOf(groupBy);
    const and = where.AND as Record<string, unknown>[];
    expect(and.some((c) => JSON.stringify(c).includes('"startsWith":"China Heilongjiang"'))).toBe(true);
  });

  it('「只看已绑定」下推为 userName/accountKey 非空', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h', filter: { onlyBound: true } });
    const where = whereOf(groupBy);
    const and = where.AND as Record<string, unknown>[];
    const hit = and.find((c) => Array.isArray((c as { OR?: unknown[] }).OR));
    expect(JSON.stringify(hit)).toContain('"userName":{"not":null}');
  });

  it('无筛选时不注入 AND（避免无谓的 SQL 复杂度）', async () => {
    const { svc, groupBy } = makeService();
    await svc.list({ range: '24h' });
    expect(whereOf(groupBy)).not.toHaveProperty('AND');
  });
});
