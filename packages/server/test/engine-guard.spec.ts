import { describe, expect, it } from 'vitest';
import { EngineService } from '../src/engine/engine.service';

/**
 * v2.0.0-a8：数据面能力守卫。
 *
 * 目的：`forwardToEngine` 在 NestJS 的 worker / 改写步骤 / 响应改写之前就 return，
 * 这些能力在引擎档位下会**静默失效**。守卫的作用是「宁可回退稳定内核，也不悄悄不执行」。
 * 这里直接驱动私有的判定逻辑，确保口径不会被后续改动悄悄放宽。
 */

type Row = {
  condition?: string;
  rewriteSteps?: string;
  rewriteReqBody?: string | null;
  rewriteResHeaders?: string;
  action?: string;
};

function makeService(rules: Row[], workers = 0) {
  const prisma = {
    rule: { findMany: async () => rules },
    worker: { count: async () => workers },
  };
  const config = { get: async () => ({}) };
  // 只测判定逻辑，不需要真实 Nest 容器
  const svc = new EngineService(config as never, prisma as never);
  const compute = (
    svc as unknown as { computeDataPlaneBlockers: () => Promise<string[]> }
  ).computeDataPlaneBlockers.bind(svc);
  return { svc, compute };
}

describe('数据面能力守卫：哪些配置会让引擎整体回退', () => {
  it('干净配置（仅基础动作 + 请求头改写）可被数据面完整承接', async () => {
    const { compute } = makeService([
      { condition: '', rewriteSteps: '[]', rewriteReqBody: null, rewriteResHeaders: '{}', action: 'mock' },
      { condition: '', rewriteSteps: '[]', rewriteReqBody: null, rewriteResHeaders: '{}', action: 'redirect' },
    ]);
    expect(await compute()).toEqual([]);
  });

  it('条件 DSL → 阻塞', async () => {
    const { compute } = makeService([{ condition: '{"op":"eq","left":"method","right":"GET"}' }]);
    expect(await compute()).toEqual([expect.stringContaining('condition')]);
  });

  it('确定性改写步骤（setHeader/setVar/regex…）不再阻塞', async () => {
    const { compute } = makeService([
      {
        rewriteSteps: JSON.stringify([
          { op: 'setVar', name: 'k', value: 'v' },
          { op: 'setHeader', dir: 'req', name: 'x', value: '${local.k}' },
          { op: 'removeHeader', dir: 'req', name: 'x-internal' },
        ]),
      },
    ]);
    expect(await compute()).toEqual([]);
  });

  it('改写步骤含脚本步（op=script）→ 阻塞', async () => {
    const { compute } = makeService([
      { rewriteSteps: '[{"op":"script","script":"ctx.headers.set(\'x\',\'1\')"}]' },
    ]);
    expect(await compute()).toEqual([expect.stringContaining('script')]);
  });

  it('改写步骤 JSON 损坏 → 保守阻塞（不静默丢弃）', async () => {
    const { compute } = makeService([{ rewriteSteps: '[{"op":"script"' }]);
    expect(await compute()).toEqual([expect.stringContaining('script')]);
  });

  it('请求体替换 → 阻塞', async () => {
    const { compute } = makeService([{ rewriteReqBody: '{"replaced":true}' }]);
    expect(await compute()).toEqual([expect.stringContaining('rewriteReqBody')]);
  });

  it('响应头改写 → 阻塞', async () => {
    const { compute } = makeService([{ rewriteResHeaders: '{"mode":"FULL","full":{"X-A":"1"}}' }]);
    expect(await compute()).toEqual([expect.stringContaining('rewriteResHeaders')]);
  });

  it('passthrough 动作 → 阻塞', async () => {
    const { compute } = makeService([{ action: 'passthrough' }]);
    expect(await compute()).toEqual([expect.stringContaining('passthrough')]);
  });

  it('已挂载 Worker → 阻塞（带数量）', async () => {
    const { compute } = makeService([], 2);
    expect(await compute()).toEqual(['Worker 脚本（2 个已挂载）']);
  });

  it('多项并存时逐条列出，供 UI 展示原因', async () => {
    const { compute } = makeService(
      [{ condition: 'x', rewriteSteps: '[]', rewriteReqBody: 'b', rewriteResHeaders: '{}', action: 'pass' }],
      1,
    );
    const list = await compute();
    expect(list.length).toBe(3);
    expect(list.join('|')).toContain('condition');
    expect(list.join('|')).toContain('rewriteReqBody');
    expect(list.join('|')).toContain('Worker');
  });

  it('存在阻塞项时 shouldHandle 返回 false（回退稳定内核）', async () => {
    const { svc } = makeService([{ condition: 'x' }]);
    await svc.syncConfig().catch(() => undefined);
    // syncConfig 会尝试下发（失败无妨），关键是守卫状态被写入
    expect(svc.dataPlaneLimitations().length).toBeGreaterThan(0);
  });
});
