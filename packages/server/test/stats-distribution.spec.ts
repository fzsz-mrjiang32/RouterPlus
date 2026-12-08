import { describe, expect, it, vi } from 'vitest';
import { TrafficService } from '../src/traffic/traffic.service';

/**
 * v0.10.1 概览「统计」子页数据契约：
 * 方法分布 / 状态码精确分布 / 命中规则排行。
 *
 * 这几项都由 stats() 一次聚合产出（与概览共用同一时间窗），
 * 所以必须保证：不额外打库（规则名一次 in 查询）、status=0 不进分布、
 * 规则被删时仍返回该条（name 为空串）而不是整行消失。
 */
function makeService(
  logs: Array<Record<string, unknown>>,
  rules: Array<{ id: string; name: string }> = [],
): { service: TrafficService; ruleFindMany: ReturnType<typeof vi.fn> } {
  const ruleFindMany = vi.fn().mockResolvedValue(rules);
  const prisma = {
    trafficLog: { findMany: vi.fn().mockResolvedValue(logs) },
    rule: { findMany: ruleFindMany },
  };
  return { service: new TrafficService(prisma as never, {} as never, {} as never, {} as never), ruleFindMany };
}

function log(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: new Date(),
    method: 'GET',
    matchedRuleId: null,
    durationMs: 10,
    status: 200,
    path: '/x',
    ...over,
  };
}

describe('v0.10.1 stats 分布与排行', () => {
  it('方法分布按次数倒序，未知方法归为 UNKNOWN', async () => {
    const { service } = makeService([
      log({ method: 'GET' }),
      log({ method: 'GET' }),
      log({ method: 'post' }),
      log({ method: null }),
    ]);
    const s = await service.stats(24, 2);
    expect(s.byMethod[0]).toEqual({ method: 'GET', count: 2 });
    expect(s.byMethod).toContainEqual({ method: 'POST', count: 1 });
    expect(s.byMethod).toContainEqual({ method: 'UNKNOWN', count: 1 });
  });

  it('状态码精确分布排除 status=0，999 正常计入', async () => {
    const { service } = makeService([
      log({ status: 200 }),
      log({ status: 200 }),
      log({ status: 404 }),
      log({ status: 999 }),
      log({ status: 0 }),
    ]);
    const s = await service.stats(24, 2);
    expect(s.byStatus[0]).toEqual({ status: 200, count: 2 });
    expect(s.byStatus.map((r) => r.status)).not.toContain(0);
    expect(s.byStatus).toContainEqual({ status: 999, count: 1 });
  });

  it('命中规则排行解析出规则名，且只查一次库', async () => {
    const { service, ruleFindMany } = makeService(
      [
        log({ matchedRuleId: 'r1' }),
        log({ matchedRuleId: 'r1' }),
        log({ matchedRuleId: 'r2' }),
        log({ matchedRuleId: null }),
      ],
      [
        { id: 'r1', name: '退出管控放行' },
        { id: 'r2', name: '证书透传' },
      ],
    );
    const s = await service.stats(24, 2);
    expect(s.topRules).toEqual([
      { ruleId: 'r1', name: '退出管控放行', count: 2 },
      { ruleId: 'r2', name: '证书透传', count: 1 },
    ]);
    expect(ruleFindMany).toHaveBeenCalledTimes(1);
  });

  it('规则已被删除时仍保留该行，name 为空串', async () => {
    const { service } = makeService([log({ matchedRuleId: 'gone' })], []);
    const s = await service.stats(24, 2);
    expect(s.topRules).toEqual([{ ruleId: 'gone', name: '', count: 1 }]);
  });

  it('没有命中规则时不查规则表（省一次空查询）', async () => {
    const { service, ruleFindMany } = makeService([log(), log()]);
    const s = await service.stats(24, 2);
    expect(s.topRules).toEqual([]);
    expect(ruleFindMany).not.toHaveBeenCalled();
  });
});
