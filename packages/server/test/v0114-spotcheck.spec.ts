import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WafAccessService } from '../src/traffic/waf-access.service';
import { CrawlerAutoBanService, ipv4Cidr } from '../src/traffic/crawler-autoban.service';
import {
  DEFAULT_CRAWLER_OPTIONS,
  evaluateCrawler,
  normalizeCrawlerOptions,
  type CrawlerOptions,
} from '../src/traffic/crawler.service';
import { TrafficService } from '../src/traffic/traffic.service';
import { PluginKernelService } from '../src/plugins/kernel/plugin-kernel.service';
import { PLUGIN_DEFS } from '../src/plugins/plugin.service';

/**
 * v0.11.4 功能抽检：把本轮四条主要改动按「用户可感知的行为」逐条钉住。
 *
 * 1. WAF 国家白名单「仅允许」模式真的拦得住名单外国家（含国家名归一化）
 * 2. 爬虫度对非正常业务状态码加分，5xx（除反爬码）不计分
 * 3. 自动封禁：滑动窗口达标才封、网段聚合、保护 IP 不封
 * 4. 概览流量消耗量（bytesIn/Out/Total）+ 插件内核快照
 */

// ---------------------------------------------------------------- WAF 国家白名单

function makeWaf(rules: Array<Record<string, unknown>>, mode: 'only' | 'exempt' = 'only') {
  const prisma = {
    wafAccessRule: {
      findMany: vi.fn().mockImplementation(({ where }: { where?: { enabled?: boolean } } = {}) =>
        Promise.resolve(rules.filter((r) => (where?.enabled === undefined ? true : r.enabled === where.enabled))),
      ),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    adminSession: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const appConfig = { get: vi.fn().mockResolvedValue({ wafTrustedIps: '', wafWhitelistMode: mode }) };
  return new WafAccessService(prisma as never, appConfig as never);
}

describe('抽检 1：WAF 国家白名单（only 模式）', () => {
  // 国家规则在表里是 kind='geo' + country/region（前端国家选择器写入的也是这两个字段）
  const whitelistCN = [{ id: 'w1', list: 'whitelist', kind: 'geo', country: 'CN', region: '', method: 'drop', enabled: true }];
  const geoDE = { country: 'Germany', region: '', city: 'Frankfurt', isp: '', org: '', asn: '', source: 'remote' as const };
  const geoCN = { country: 'China', region: 'Heilongjiang', city: 'Harbin', isp: '', org: '', asn: '', source: 'remote' as const };

  it('名单外国家（德国 IP）→ 拦截，而不是放行', async () => {
    const verdict = await makeWaf(whitelistCN).evaluate('5.9.1.2', geoDE);
    expect(verdict.action).toBe('block');
    expect(verdict.action === 'block' && verdict.hit.kind).toBe('exclusive');
  });

  it('白名单国家（中国 IP）→ 放行', async () => {
    const verdict = await makeWaf(whitelistCN).evaluate('1.2.4.8', geoCN);
    expect(verdict.action).toBe('allow');
  });

  it('填中文「中国」也能命中英文 China（国家名归一化）', async () => {
    const svc = makeWaf([{ id: 'w1', list: 'whitelist', kind: 'geo', country: '中国', region: '', method: 'drop', enabled: true }]);
    expect((await svc.evaluate('1.2.4.8', geoCN)).action).toBe('allow');
  });

  it('切到 exempt 模式退回旧行为：名单外国家不拦', async () => {
    const verdict = await makeWaf(whitelistCN, 'exempt').evaluate('5.9.1.2', geoDE);
    expect(verdict.action).toBe('none');
  });
});

// ---------------------------------------------------------------- 爬虫状态码分值

describe('抽检 2：爬虫度状态码加分', () => {
  // 正常浏览器请求打底（0 分），这样总分就等于响应维贡献，断言不被请求侧干扰
  const base = {
    path: '/api/user/info',
    reqHeaders: JSON.stringify({
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9',
      origin: 'https://example.com',
      'sec-fetch-mode': 'cors',
    }),
  };

  it('404 命中响应维，加 15 分', () => {
    const r = evaluateCrawler({ ...base, respStatus: 404 });
    const hits = JSON.parse(r.hitsText) as { response: { hit: boolean; evidence: string } };
    expect(hits.response.hit).toBe(true);
    expect(hits.response.evidence).toContain('404');
    expect(r.score).toBe(15);
  });

  it('500 属服务端故障，不加分', () => {
    const r = evaluateCrawler({ ...base, respStatus: 500 });
    const hits = JSON.parse(r.hitsText) as { response: { hit: boolean } };
    expect(hits.response.hit).toBe(false);
    expect(r.score).toBe(0);
  });

  it('521 / 530 是反爬拦截码：加 40 分并触发 65 硬底', () => {
    expect(evaluateCrawler({ ...base, respStatus: 521 }).score).toBe(65);
    expect(evaluateCrawler({ ...base, respStatus: 530 }).score).toBe(65);
  });

  it('分值可配：把 404 改成 0 后不再加分', () => {
    const custom: CrawlerOptions = normalizeCrawlerOptions(
      JSON.stringify({ statusPoints: { ...DEFAULT_CRAWLER_OPTIONS.statusPoints, '404': 0 } }),
    );
    const r = evaluateCrawler({ ...base, respStatus: 404 }, {}, [], custom);
    expect(r.score).toBe(0);
  });

  it('分值不超过响应维权重（防止单项撑爆总分）', () => {
    const custom = normalizeCrawlerOptions(JSON.stringify({ statusPoints: { '404': 999 } }));
    const r = evaluateCrawler({ ...base, respStatus: 404 }, {}, [], custom);
    expect(r.score).toBe(custom.weights.response);
  });
});

// ---------------------------------------------------------------- 自动封禁

function makeAutoBan(crawlerConfig: Record<string, unknown> = {}) {
  const upsert = vi.fn().mockResolvedValue({});
  const prisma = {
    bannedIp: { upsert },
    adminSession: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  const cfg = JSON.stringify({
    enabled: true,
    autoBan: { enabled: true, score: 85, windowMin: 10, hits: 3, ttlHours: 24, cidrPrefix: 24, cidrMin: 3, method: 'drop' },
    ...crawlerConfig,
  });
  const appConfig = { get: vi.fn().mockResolvedValue({ crawlerConfig: cfg }) };
  return { svc: new CrawlerAutoBanService(appConfig as never, prisma as never), upsert };
}

describe('抽检 3：智能反爬自动封禁', () => {
  beforeEach(() => vi.useRealTimers());

  it('单次高分不封，窗口内达标才封', async () => {
    const { svc, upsert } = makeAutoBan();
    await svc.observe({ ip: '203.0.113.9', score: 95 });
    await svc.observe({ ip: '203.0.113.9', score: 95 });
    expect(upsert).not.toHaveBeenCalled();
    await svc.observe({ ip: '203.0.113.9', score: 95 });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0].create.ip).toBe('203.0.113.9');
    expect(upsert.mock.calls[0][0].create.reason).toContain('自动封禁');
  });

  it('未达分数阈值的流量不计数', async () => {
    const { svc, upsert } = makeAutoBan();
    for (let i = 0; i < 5; i += 1) await svc.observe({ ip: '203.0.113.10', score: 60 });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('私网 / 本机受保护，永不自动封禁', async () => {
    const { svc, upsert } = makeAutoBan();
    for (let i = 0; i < 4; i += 1) await svc.observe({ ip: '192.168.1.20', score: 99 });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('同 /24 内 3 个 IP 达标 → 聚合封整段', async () => {
    const { svc, upsert } = makeAutoBan();
    for (const ip of ['203.0.113.11', '203.0.113.12', '203.0.113.13']) {
      for (let i = 0; i < 3; i += 1) await svc.observe({ ip, score: 99 });
    }
    const cidrCall = upsert.mock.calls.find((c) => String(c[0].create.ip).includes('/24'));
    expect(cidrCall).toBeTruthy();
    expect(cidrCall![0].create.ip).toBe('203.0.113.0/24');
    expect(cidrCall![0].create.reason).toContain('网段');
  });

  it('ipv4Cidr 归一化：主机位清零、非法输入返回 null', () => {
    expect(ipv4Cidr('203.0.113.77', 24)).toBe('203.0.113.0/24');
    expect(ipv4Cidr('203.0.113.77', 16)).toBe('203.0.0.0/16');
    expect(ipv4Cidr('not-an-ip', 24)).toBeNull();
    expect(ipv4Cidr('2001:db8::1', 24)).toBeNull();
  });

  it('自动封禁关闭时完全不动作', async () => {
    const { svc, upsert } = makeAutoBan({ autoBan: { enabled: false, score: 85, windowMin: 10, hits: 3, ttlHours: 24, cidrPrefix: 24, cidrMin: 3, method: 'drop' } });
    for (let i = 0; i < 5; i += 1) await svc.observe({ ip: '203.0.113.30', score: 99 });
    expect(upsert).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- 概览流量消耗

describe('抽检 4：概览流量消耗量统计', () => {
  it('bytesIn / bytesOut / bytesTotal 按窗口内 reqSize+respSize 汇总', async () => {
    const now = Date.now();
    const logs = [
      { ts: new Date(now - 1000), method: 'GET', matchedRuleId: null, durationMs: 10, status: 200, path: '/a', reqSize: 1000, respSize: 20_000 },
      { ts: new Date(now - 2000), method: 'POST', matchedRuleId: 'r1', durationMs: 30, status: 404, path: '/b', reqSize: 500, respSize: 4500 },
      // 历史脏数据：大小为 null 时按 0 计，不能出现 NaN
      { ts: new Date(now - 3000), method: 'GET', matchedRuleId: null, durationMs: 5, status: 200, path: '/c', reqSize: null, respSize: null },
    ];
    const prisma = {
      trafficLog: { findMany: vi.fn().mockResolvedValue(logs) },
      rule: { findMany: vi.fn().mockResolvedValue([]) },
      trafficBucket: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new TrafficService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    const stats = (await svc.stats(24)) as unknown as { bytesIn: number; bytesOut: number; bytesTotal: number };
    expect(stats.bytesIn).toBe(1500);
    expect(stats.bytesOut).toBe(24_500);
    expect(stats.bytesTotal).toBe(26_000);
  });
});

// ---------------------------------------------------------------- 插件内核

describe('抽检 5：插件系统内核化', () => {
  // 第4条：插件清单收敛为只有 boeyu 一个模块（原 6 个内置模块能力已写进内核）
  it('插件清单只有 boeyu 一个模块，且声明它提供的能力', () => {
    const ids = PLUGIN_DEFS.map((d) => d.id);
    expect(PLUGIN_DEFS).toHaveLength(1);
    expect(ids).toEqual(['identity.boeyu']);
  });

  it('内核快照暴露切点/订阅/能力，核心能力打点仍在，UI 字段来自 binder', () => {
    const kernel = new PluginKernelService();
    kernel.onModuleInit();
    const snap = kernel.snapshot();
    expect(snap.ready).toBe(true);
    expect(snap.builtin).toBe(0);
    expect(snap.external).toBe(1);
    expect(snap.capabilities).toContain('strategy.editor');
    expect(snap.hookPoints.length).toBeGreaterThan(0);
    expect(snap.hooks.some((h) => h.plugins.length > 0)).toBe(true);
    // 原 dns 内置模块字段已不在插件清单；boeyu 的字段来自 binder
    const boeyu = PLUGIN_DEFS.find((d) => d.id === 'identity.boeyu')!;
    expect(boeyu.fields.map((f) => f.key)).toEqual(['parseLogin', 'parseStrategy', 'ttlHours']);
    expect(boeyu.fields[0].type).toBe('boolean');
  });

  it('hook 真的会被业务切点触发：ban:applied 打点 + 广播 ipban:observed', async () => {
    const kernel = new PluginKernelService();
    kernel.onModuleInit();
    await kernel.runHook('ban:applied', { ip: '203.0.113.9', method: 'drop' });
    const snap = kernel.snapshot();
    expect(snap.metrics['ipban:banned']).toBe(1);
    expect(snap.metrics['hook:ban:applied']).toBe(1);
    expect(snap.recent.some((e) => e.name === 'ipban:observed')).toBe(true);
  });

  it('插件 handler 抛错不影响其它插件，也不影响调用方', async () => {
    const kernel = new PluginKernelService();
    kernel.onModuleInit();
    // 载荷里放一个 getter 炸弹：handler 读取时会抛
    const evil = {
      get score(): number {
        throw new Error('boom');
      },
    };
    await expect(kernel.runHook('crawler:scored', evil as unknown as Record<string, unknown>)).resolves.toBeUndefined();
  });
});
