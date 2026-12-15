import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RuleStatsService, RULE_STATS_FLUSH_MS } from '../src/rules/rule-stats.service';

/**
 * F10.19 双口径统计：
 * - matchCount = 条件评估命中（requestPassedIds 钩子 recordMatch）
 * - execCount  = markApplied 钩子 recordExec（被接管/短路不计执行）
 * - 内存聚合 + 15s flush（重启允许 ≤15s 误差）；dry-run 不挂钩子（口径见服务注释）。
 */
function makePrisma(update = vi.fn(async () => ({}))) {
  return {
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
    rule: { update },
  };
}

describe('RuleStatsService：内存计数（O(1)，零 IO）', () => {
  it('recordMatch / recordExec 只写内存 Map，不触库', () => {
    const prisma = makePrisma();
    const svc = new RuleStatsService(prisma as never);
    svc.recordMatch('r1');
    svc.recordMatch('r1');
    svc.recordExec('r1');
    const snap = svc.snapshot();
    expect(snap.get('r1')).toMatchObject({ matchDelta: 2, execDelta: 1 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('lastMatchAt 随最后一次匹配刷新', () => {
    const svc = new RuleStatsService(makePrisma() as never);
    const t1 = new Date('2026-12-07T01:00:00Z');
    const t2 = new Date('2026-12-07T02:00:00Z');
    svc.recordMatch('r1', t1);
    svc.recordMatch('r1', t2);
    expect(svc.snapshot().get('r1')?.lastMatchAt).toBe(t2);
  });

  it('空 ruleId / 异常入参不 throw', () => {
    const svc = new RuleStatsService(makePrisma() as never);
    expect(() => svc.recordMatch('')).not.toThrow();
    expect(() => svc.recordExec(undefined as never)).not.toThrow();
    expect(svc.snapshot().size).toBe(0);
  });
});

describe('RuleStatsService：15s flush 增量落库', () => {
  it('flush 用 $transaction increment 落库并清零 delta', async () => {
    const update = vi.fn(async () => ({}));
    const svc = new RuleStatsService(makePrisma(update) as never);
    svc.recordMatch('r1');
    svc.recordMatch('r1');
    svc.recordExec('r1');
    const n = await svc.flush();
    expect(n).toBe(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { matchCount: { increment: 2 }, execCount: { increment: 1 }, lastMatchAt: expect.any(Date) },
    });
    expect(svc.snapshot().size).toBe(0);
    // 再 flush 无增量时零 IO
    expect(await svc.flush()).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('flush 失败保留 delta，下轮重试（重启丢失窗口 ≤15s，允许误差）', async () => {
    const failing = {
      $transaction: vi.fn(async () => {
        throw new Error('busy');
      }),
      rule: { update: vi.fn() },
    };
    const svc = new RuleStatsService(failing as never);
    svc.recordMatch('r1', new Date('2026-12-07T01:00:00Z'));
    await expect(svc.flush()).resolves.toBe(0);
    // delta 保留下轮重试
    expect(svc.snapshot().get('r1')).toMatchObject({ matchDelta: 1 });
    const healthy = makePrisma();
    (svc as unknown as { prisma: unknown }).prisma = healthy;
    await expect(svc.flush()).resolves.toBe(1);
    expect(svc.snapshot().size).toBe(0);
  });

  it('flush 常量口径 = 15s', () => {
    expect(RULE_STATS_FLUSH_MS).toBe(15_000);
  });

  it('start 建立定时器；onModuleDestroy 清理并补 flush', async () => {
    vi.useFakeTimers();
    const update = vi.fn(async () => ({}));
    const svc = new RuleStatsService(makePrisma(update) as never);
    svc.start(10);
    svc.recordMatch('r1');
    await vi.advanceTimersByTimeAsync(15);
    expect(update).toHaveBeenCalled();
    await svc.onModuleDestroy();
    vi.useRealTimers();
  });
});

/** dry-run / 规则页预览不挂计数：架构 §G.11 口径 —— 钩子只存在于 proxy.middleware 真实转发链路。 */
describe('双口径语义（接管/短路不计执行的钩子归属）', () => {
  it('markApplied 对位 recordExec：只有 applied 规则产生 execDelta', () => {
    // 模拟 proxy 中间件语义：requestPassed 全部 recordMatch；早退动作才 recordExec
    const svc = new RuleStatsService(makePrisma() as never);
    const requestPassedIds = ['mock-high', 'mock-low'];
    for (const id of requestPassedIds) svc.recordMatch(id);
    // mock-high 早退执行；mock-low 被短路 → 只计匹配不计执行
    svc.recordExec('mock-high');
    const snap = svc.snapshot();
    expect(snap.get('mock-high')).toMatchObject({ matchDelta: 1, execDelta: 1 });
    expect(snap.get('mock-low')).toMatchObject({ matchDelta: 1, execDelta: 0 });
  });
});
