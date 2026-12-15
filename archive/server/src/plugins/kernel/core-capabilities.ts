import type { HookHandler, HookPoint } from './types';
import type { SearchProvider } from './search';

/**
 * 第4条：核心能力（core capabilities）。
 *
 * 过去 DNS / 证书 / IP 封禁 / 多站点 / WAF / 反爬被伪装成 6 个「内置插件模块」，
 * 让用户误以为它们是可选模块。实际上这些能力本来就写死在主干 service 里，
 * 插件层只是挂了几个打点 hook 和一个搜索 provider。
 *
 * 现在把它们**直接写进内核**（本文件）：内核启动时注册这些 handler，
 * 不再需要「内置模块」这层外壳。插件清单因此只剩 boeyu 一个真正的模块——
 * 删除它即删除该模块提供的全部功能，主干不留功能残壳。
 *
 * 注意：这些 handler 只做观测打点（bump / emit），不改变业务结果；
 * 搜索 provider 是只读查询。把它们从「插件」降级为「内核能力」不影响行为。
 */

/** 内核直接注册的 hook（pluginId 固定为 'core'） */
export const CORE_HOOKS: ReadonlyArray<{
  id: string;
  hooks: Partial<Record<HookPoint, HookHandler>>;
}> = [
  {
    id: 'core.ipban',
    hooks: {
      'ban:applied': async (ctx, api) => {
        api.bump('ipban:banned');
        await api.emit('ipban:observed', {
          ip: String(ctx.payload.ip ?? ''),
          method: String(ctx.payload.method ?? 'drop'),
        });
      },
    },
  },
  {
    id: 'core.multisite',
    hooks: {
      'traffic:recorded': (ctx, api) => {
        api.bump('multisite:recorded');
        const site = String(ctx.payload.siteName ?? '');
        if (site) api.bump(`multisite:site:${site}`);
      },
    },
  },
  {
    id: 'core.waf',
    hooks: {
      'traffic:recorded': (ctx, api) => {
        if (ctx.payload.wafHit) api.bump('waf:hit');
      },
    },
  },
  {
    id: 'core.crawler',
    hooks: {
      'crawler:scored': (ctx, api) => {
        const score = Number(ctx.payload.score ?? 0);
        api.bump('crawler:scored');
        if (score >= 65) api.bump('crawler:high');
      },
    },
  },
];

/**
 * 内核内置的搜索 provider（爬虫标记路径）。
 * 从原 security.crawler 插件迁出——它不依赖插件开关，是主干固有的只读检索能力。
 */
export const CORE_SEARCH_PROVIDERS: readonly SearchProvider[] = [
  {
    group: 'crawler-mark',
    label: '爬虫标记',
    weight: 120,
    async search(query, limit, ctx) {
      const bare = query.replace(/^\/+/, '') || query;
      const rows = (await ctx.db.crawlerPathMark.findMany({
        where: { OR: [{ path: { contains: bare } }, { note: { contains: query } }] },
        take: limit,
        orderBy: { createdAt: 'desc' },
      })) as Array<{ id: string; path: string; matchType: string; note?: string | null }>;
      return rows.map((row) => ({
        id: row.id,
        title: `/${row.path.replace(/^\/+/, '')}`,
        subtitle: `${row.matchType === 'exact' ? '精确' : '前缀'}匹配${row.note ? ` · ${row.note}` : ''}`,
        to: '/settings?section=antibot',
        extra: row.note ?? '',
      }));
    },
  },
];
