import { describe, expect, it, vi } from 'vitest';
import { PluginSearchService } from '../src/plugins/kernel/plugin-search.service';
import { SEARCH_PROVIDER_LIMIT, SEARCH_PROVIDER_TIMEOUT_MS } from '../src/plugins/kernel/search';

/**
 * 插件搜索聚合（v1.0.1 搜索扩展点）四条硬性保证：
 * 空词不查库、只查启用插件、单插件失败/超时不拖垮整体、返回条数被上限夹住。
 *
 * 第4条起：爬虫标记搜索是内核核心 provider（不随插件开关消失），
 * 只把 Prisma 与 PluginService 换成桩，确保契约与真实 provider 一起被测到。
 */

type FindMany = (args: { take?: number; where?: unknown }) => Promise<unknown[]>;

function makeService(opts: {
  enabled?: boolean;
  findMany: FindMany;
}) {
  const prisma = { crawlerPathMark: { findMany: opts.findMany } };
  const plugins = { isEnabled: vi.fn(async () => opts.enabled ?? true) };
  const svc = new PluginSearchService(prisma as never, plugins as never);
  return { svc, plugins, findMany: opts.findMany };
}

const rows = [
  { id: 'm1', path: '/admin', matchType: 'exact', note: '后台' },
  { id: 'm2', path: '/api/admin', matchType: 'prefix', note: null },
  { id: 'm3', path: '/admin/login', matchType: 'prefix', note: '登录' },
];

describe('PluginSearchService', () => {
  it('空关键词直接返回空数组，不查库', async () => {
    const findMany = vi.fn(async () => rows);
    const { svc } = makeService({ findMany });
    expect(await svc.search('')).toEqual([]);
    expect(await svc.search('   ')).toEqual([]);
    expect(await svc.search(undefined as unknown as string)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('第4条：核心搜索能力不依赖插件开关——关掉模块后仍能查到爬虫标记', async () => {
    const findMany = vi.fn(async () => rows);
    const { svc } = makeService({ enabled: false, findMany });
    const groups = await svc.search('admin');
    // 爬虫标记搜索已写进内核（核心能力），不再随「内置模块」开关消失
    expect(groups).toHaveLength(1);
    expect(groups[0].pluginId).toBe('core');
    expect(findMany).toHaveBeenCalled();
  });

  it('启用时聚合成带 label/weight 的分组，命中映射到控制台路径', async () => {
    const findMany = vi.fn(async () => rows);
    const { svc } = makeService({ findMany });
    const groups = await svc.search('  ADMIN  ');

    expect(groups).toHaveLength(1);
    const g = groups[0];
    expect(g.group).toBe('crawler-mark');
    expect(g.label).toBe('爬虫标记');
    expect(g.weight).toBe(120);
    expect(g.pluginId).toBe('core');
    expect(g.hits.map((h) => h.id)).toEqual(['m1', 'm2', 'm3']);
    expect(g.hits[0]).toMatchObject({ title: '/admin', to: '/settings?section=antibot' });
    // 精确/前缀在副标题里说清楚，用户能判断该不该点
    expect(g.hits[0].subtitle).toContain('精确匹配');
    expect(g.hits[1].subtitle).toContain('前缀匹配');
    // 关键词已由内核 trim + 小写，provider 不必再归一化
    expect((findMany.mock.calls[0][0] as { where: unknown }).where).toEqual({
      OR: [{ path: { contains: 'admin' } }, { note: { contains: 'admin' } }],
    });
  });

  it('provider 抛错时静默降级为空结果，不冒泡到 GraphQL', async () => {
    const { svc } = makeService({
      findMany: async () => {
        throw new Error('db is locked');
      },
    });
    await expect(svc.search('admin')).resolves.toEqual([]);
  });

  it('provider 卡死时按超时放弃，不让搜索面板转圈', async () => {
    const { svc } = makeService({
      findMany: () => new Promise<unknown[]>(() => {}),
    });
    const started = Date.now();
    const groups = await svc.search('admin');
    expect(groups).toEqual([]);
    expect(Date.now() - started).toBeLessThan(SEARCH_PROVIDER_TIMEOUT_MS + 700);
  });

  it('limit 只能收紧不能放宽：传 2 就只拿 2 条，传 999 仍被夹到内核上限', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      path: `/p${i}`,
      matchType: 'prefix',
      note: null,
    }));

    const findMany = vi.fn(async (args: { take?: number }) => many.slice(0, args.take));
    const { svc } = makeService({ findMany });

    const tight = await svc.search('p', 2);
    expect(tight[0].hits).toHaveLength(2);
    expect((findMany.mock.calls[0][0] as { take: number }).take).toBe(2);

    findMany.mockClear();
    const wide = await svc.search('p', 999);
    expect(wide[0].hits).toHaveLength(SEARCH_PROVIDER_LIMIT);
    expect((findMany.mock.calls[0][0] as { take: number }).take).toBe(SEARCH_PROVIDER_LIMIT);
  });

});
