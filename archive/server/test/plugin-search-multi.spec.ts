import { describe, expect, it, vi } from 'vitest';

/**
 * 多插件聚合行为：排序、失败隔离、脏命中过滤。
 *
 * 这里把内置插件清单换成三个可控的假 provider——用真实爬虫插件测不了
 * 「一个插件抛错、另一个照常返回」这类交叉场景。
 */

const providers = {
  alpha: {
    group: 'alpha-group',
    label: '甲组',
    weight: 200,
    search: vi.fn(async () => [
      { id: 'a1', title: '甲一', to: '/a1' },
      { id: 'a2', title: '甲二', subtitle: '副标题', to: '/a2' },
    ]),
  },
  beta: {
    group: 'beta-group',
    label: '乙组',
    weight: 100,
    search: vi.fn(async () => {
      throw new Error('provider 炸了');
    }),
  },
  gamma: {
    group: 'gamma-group',
    label: '丙组',
    weight: 100,
    search: vi.fn(async () => [
      { id: 'g1', title: '丙一', to: '/g1' },
      // 脏数据：缺 title / 缺 to / null，必须逐条丢弃而不是整组报错
      { id: 'g2', to: '/g2' },
      { id: 'g3', title: '丙三' },
      null,
    ]),
  },
  delta: {
    group: 'delta-group',
    label: '丁组',
    weight: 150,
    search: vi.fn(async () => [] as unknown[]),
  },
};

const enabled = new Set(['p.alpha', 'p.beta', 'p.gamma', 'p.delta']);

vi.mock('../src/plugins/builtin', () => ({
  ALL_PLUGINS: [
    { id: 'p.alpha', search: providers.alpha },
    { id: 'p.beta', search: providers.beta },
    { id: 'p.gamma', search: providers.gamma },
    { id: 'p.delta', search: providers.delta },
    { id: 'p.no-search' },
  ],
}));

const { PluginSearchService } = await import('../src/plugins/kernel/plugin-search.service');

function makeService(isEnabled = async (id: string) => enabled.has(id)) {
  const prisma = {};
  return new PluginSearchService(prisma as never, { isEnabled } as never);
}

describe('PluginSearchService 多插件聚合', () => {
  it('按 weight 升序返回，weight 相同按 label 排序', async () => {
    const groups = await makeService().search('x');
    expect(groups.map((g) => g.group)).toEqual(['gamma-group', 'alpha-group']);
  });

  it('单个插件抛错只丢它自己的分组，其它分组照常返回', async () => {
    const groups = await makeService().search('x');
    expect(groups.some((g) => g.group === 'beta-group')).toBe(false);
    expect(groups.map((g) => g.group)).toEqual(['gamma-group', 'alpha-group']);
  });

  it('脏命中被逐条丢弃，好命中保留', async () => {
    const groups = await makeService().search('x');
    const gamma = groups.find((g) => g.group === 'gamma-group')!;
    expect(gamma.hits.map((h) => h.id)).toEqual(['g1']);
  });

  it('没有命中的插件不产生空分组（前端不会渲染空标题）', async () => {
    const groups = await makeService().search('x');
    expect(groups.some((g) => g.group === 'delta-group')).toBe(false);
    for (const g of groups) expect(g.hits.length).toBeGreaterThan(0);
  });

  it('只调启用的插件；全部关闭时直接返回空且不调用任何 provider', async () => {
    providers.alpha.search.mockClear();
    const groups = await makeService(async () => false).search('x');
    expect(groups).toEqual([]);
    expect(providers.alpha.search).not.toHaveBeenCalled();
  });

  it('没有注册 search 的插件被跳过，不会因缺少 search 抛错', async () => {
    const groups = await makeService().search('x');
    expect(groups.length).toBeGreaterThan(0);
  });

  it('provider 收到的是 trim + 小写后的关键词与本分组上限', async () => {
    providers.alpha.search.mockClear();
    await makeService().search('  AbC  ', 3);
    expect(providers.alpha.search).toHaveBeenCalledWith('abc', 3, expect.any(Object));
  });
});
