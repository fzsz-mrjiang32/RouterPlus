import { describe, expect, it } from 'vitest';
import { buildTrafficWhere, resolveMatchMode, type TrafficFilter } from '../src/traffic/traffic.service';

describe('buildTrafficWhere：deviceId 轴（F10.9）', () => {
  it('deviceId 同时匹配 deviceIds contains 与旧 deviceKey 轴（一次输入两轴都查）', () => {
    const where = buildTrafficWhere({ deviceId: 'DEV123' });
    const andClause = (where.AND as Array<Record<string, unknown>>).find((c) => 'OR' in c);
    expect(andClause).toBeTruthy();
    const ors = (andClause as { OR: Array<Record<string, unknown>> }).OR;
    expect(ors).toContainEqual({ deviceIds: { contains: 'DEV123' } });
    expect(ors).toContainEqual({ deviceKey: 'DEV123' });
  });

  it('deviceId 空白串忽略', () => {
    expect(buildTrafficWhere({ deviceId: '   ' }).AND).toBeUndefined();
  });
});

describe('buildTrafficWhere：userId 轴三级口径（F10.9）', () => {
  it('预解析命中：deviceIds OR contains + clientIp in ips', () => {
    const where = buildTrafficWhere({
      userId: 'acc_1',
      userIdMatch: { deviceIds: ['d1', 'd2'], ips: ['1.1.1.1', '2.2.2.2'] },
    });
    const andClause = (where.AND as Array<Record<string, unknown>>).find((c) => 'OR' in c) as { OR: Array<Record<string, unknown>> };
    expect(andClause.OR).toContainEqual({ deviceIds: { contains: 'd1' } });
    expect(andClause.OR).toContainEqual({ deviceIds: { contains: 'd2' } });
    expect(andClause.OR).toContainEqual({ clientIp: { in: ['1.1.1.1', '2.2.2.2'] } });
  });

  it('deviceIds 超 20 截断、ips 超 100 截断', () => {
    const deviceIds = Array.from({ length: 30 }, (_, i) => `d${i}`);
    const ips = Array.from({ length: 150 }, (_, i) => `10.0.${Math.floor(i / 256)}.${i % 256}`);
    const where = buildTrafficWhere({ userId: 'acc_1', userIdMatch: { deviceIds, ips } });
    const andClause = (where.AND as Array<Record<string, unknown>>).find((c) => 'OR' in c) as { OR: Array<Record<string, unknown>> };
    const ors = andClause.OR;
    const deviceOrs = ors.filter((o) => 'deviceIds' in o);
    expect(deviceOrs.length).toBe(20);
    const ipOr = ors.find((o) => 'clientIp' in o) as { clientIp: { in: string[] } };
    expect(ipOr.clientIp.in.length).toBe(100);
  });

  it('未命中身份（userIdMatch 空）不产生 OR 条件（回退 userName 由 resolveMatchMode 标注）', () => {
    const where = buildTrafficWhere({ userId: 'acc_1', userIdMatch: { deviceIds: [], ips: [] }, userIdFallback: true });
    expect(where.OR).toBeUndefined();
    expect(where.AND).toBeUndefined();
  });
});

describe('buildTrafficWhere：hitRuleId（F10.19 带引号 contains）', () => {
  it('带引号全等式 LIKE，杜绝 cuid 前缀误伤', () => {
    const where = buildTrafficWhere({ hitRuleId: 'rule_1' });
    expect(where.hitRuleIds).toEqual({ contains: '"rule_1"' });
  });

  it('空白 id 忽略', () => {
    expect(buildTrafficWhere({ hitRuleId: ' ' }).hitRuleIds).toBeUndefined();
  });
});

describe('buildTrafficWhere：与既有筛选叠加不互覆盖', () => {
  it('deviceId + 命中规则 + 模糊文本同时生效', () => {
    const where = buildTrafficWhere({
      deviceId: 'DEV1',
      hitRuleId: 'r1',
      fuzzyFields: ['path'],
      fuzzyText: 'login',
    });
    const ands = where.AND as Array<Record<string, unknown>>;
    // deviceId 轴 OR + 模糊字段 OR，两组互不覆盖
    expect(ands.length).toBe(2);
    expect(JSON.stringify(ands)).toContain('"deviceIds":{"contains":"DEV1"}');
    expect(JSON.stringify(ands)).toContain('"path":{"contains":"login"}');
    expect(where.hitRuleIds).toEqual({ contains: '"r1"' });
  });
});

describe('resolveMatchMode 匹配口径说明', () => {
  it('deviceId 轴优先', () => {
    expect(resolveMatchMode({ deviceId: 'x', userId: 'y' } as TrafficFilter)).toBe('deviceId');
  });
  it('userId 命中身份 → deviceId+ip', () => {
    expect(
      resolveMatchMode({ userId: 'y', userIdMatch: { deviceIds: ['d1'], ips: ['1.1.1.1'] } } as TrafficFilter),
    ).toBe('deviceId+ip');
  });
  it('userId 未命中 → userName 口径', () => {
    expect(resolveMatchMode({ userId: 'y', userIdMatch: { deviceIds: [], ips: [] } } as TrafficFilter)).toBe('userName');
    expect(resolveMatchMode({ userId: 'y', userIdFallback: true } as TrafficFilter)).toBe('userName');
  });
  it('无身份筛选 → null', () => {
    expect(resolveMatchMode({} as TrafficFilter)).toBeNull();
  });
});
