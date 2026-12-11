import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildBlockReason, isBlockedRow, parseWafHit } from '../src/traffic/block-reason';
import {
  CrawlerService,
  IDC_TOKENS,
  disabledCrawlerEvaluation,
  evaluateCrawler,
  isIdcIsp,
  matchIdcNetwork,
  normalizeCrawlerOptions,
} from '../src/traffic/crawler.service';
import { buildTrafficWhere } from '../src/traffic/traffic.service';
import { toTrafficFilter } from '../src/graphql/traffic.resolver';
import { pickShortDeviceId } from '../src/gateway/device-id-hints';
import { extractDeviceIds } from '../src/traffic/device-identity';
import { RADAR_MIN_RATIO, crawlerRadarPoints, parseCrawlerHits, radarRatios } from '../../web/src/utils/crawler-radar';
// web 的 block-reason 依赖 i18n（模块顶层读 localStorage），node 环境需先桩掉再动态引入
type WebBlockReason = typeof import('../../web/src/utils/block-reason');
let webBlock: WebBlockReason;
beforeAll(async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  webBlock = await import('../../web/src/utils/block-reason');
});

/**
 * v0.11.7 功能抽检：把本轮修复按「用户可感知的行为」钉住。
 *
 * 1. 设备号不反查：宽口径 deviceIds 也参与挑选，早退路径同样反查
 * 2. 爬虫分数不按设置来：实时评分读 crawlerConfig；IDC 特征同时看 isp/org/asn
 * 3. 蜘蛛图多维低分时渲染错乱：多边形与顶点共用带下限的半径
 * 4. 筛选器太少 + {n} 占位符：新增 ID/IP/站点/时间范围；默认显示所有流量
 * 5. 999 流量显示拦截原因：blockReason 推导口径
 */

// ---------------------------------------------------------------- 1. 设备号反查

describe('抽检 1：设备号反查不再漏', () => {
  it('宽口径 deviceIds 里的 16 位 hex 能被 pickShortDeviceId 挑出来', () => {
    // 旧实现只把 hints 白名单字段喂给 pickShortDeviceId，
    // 设备号明明落进了 deviceIds（宽口径键名匹配），pendingDeviceId 却恒为空 → 完全不反查。
    const deviceIds = extractDeviceIds({
      query: { deviceId: '22a6b25ff190596b' },
      reqBodyText: null,
      reqContentType: null,
    });
    expect(deviceIds).toContain('22a6b25ff190596b');
    expect(pickShortDeviceId(deviceIds)).toBe('22A6B25FF190596B');
  });

  it('32 位 uid 与中文名不会被误当成设备号去反查', () => {
    const did = pickShortDeviceId([
      '5209988076af4a34b4aadc76912a5367',
      '王玉玲',
      'FZ4779118240',
      '22A6B25FF190596B',
    ]);
    expect(did).toBe('22A6B25FF190596B');
  });

  it('没有任何 16 位 hex 时返回 null（不发起反查）', () => {
    expect(pickShortDeviceId(['5209988076af4a34b4aadc76912a5367', '张三'])).toBeNull();
    expect(pickShortDeviceId([])).toBeNull();
  });
});

// ---------------------------------------------------------------- 2. 爬虫评分按设置

function makeCrawlerService(crawlerConfig: string) {
  const prisma = { crawlerPathMark: { findMany: vi.fn().mockResolvedValue([]) } };
  const appConfig = { get: vi.fn().mockResolvedValue({ crawlerConfig }) };
  return { svc: new CrawlerService(prisma as never, appConfig as never), appConfig };
}

const BROWSER_HEADERS = JSON.stringify({
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'accept-language': 'zh-CN,zh;q=0.9',
});

describe('抽检 2：实时评分必须读设置', () => {
  it('设置里调高状态码分值，实时评分跟着变（此前恒用默认参数）', async () => {
    const row = { path: '/api/user/info', reqHeaders: BROWSER_HEADERS, respStatus: 404 };
    const { svc: def } = makeCrawlerService('');
    const base = await def.evaluate(row);

    const custom = JSON.stringify({ statusPoints: { '404': 90 } });
    const { svc: tuned } = makeCrawlerService(custom);
    const after = await tuned.evaluate(row);

    expect(after.score).toBeGreaterThan(base.score);
  });

  it('设置里把权重改成 0，该维度不再贡献分数', async () => {
    const row = { path: '/wp-admin/index.php', reqHeaders: BROWSER_HEADERS, respStatus: 200 };
    const { svc: def } = makeCrawlerService('');
    const base = await def.evaluate(row);

    const { svc: zeroed } = makeCrawlerService(JSON.stringify({ weights: { request: 0 } }));
    const after = await zeroed.evaluate(row);
    expect(after.score).toBeLessThan(base.score);
  });

  it('设置里调低阈值，label 跟着变', async () => {
    const row = { path: '/wp-admin/index.php', reqHeaders: BROWSER_HEADERS, respStatus: 200 };
    const { svc: def } = makeCrawlerService('');
    const base = await def.evaluate(row);

    const { svc: loose } = makeCrawlerService(JSON.stringify({ highThreshold: 1, mediumThreshold: 1 }));
    const after = await loose.evaluate(row);
    expect(base.label).toBe('low');
    expect(after.label).toBe('high');
  });

  it('关闭智能反爬 → 0 分 / low / 七维全未命中（结构不变，前端无需特判）', async () => {
    const { svc } = makeCrawlerService(JSON.stringify({ enabled: false }));
    const res = await svc.evaluate({ path: '/wp-login.php', reqHeaders: BROWSER_HEADERS, respStatus: 999 });
    expect(res.score).toBe(0);
    expect(res.label).toBe('low');
    const hits = JSON.parse(res.hitsText) as Record<string, unknown>;
    for (const dim of ['response', 'body', 'request', 'ua', 'behavior', 'ipRange', 'geo']) {
      expect(hits).toHaveProperty(dim);
    }
    expect(disabledCrawlerEvaluation().score).toBe(0);
  });

  it('配置读取失败回退默认参数，绝不 throw', async () => {
    const prisma = { crawlerPathMark: { findMany: vi.fn().mockResolvedValue([]) } };
    const appConfig = { get: vi.fn().mockRejectedValue(new Error('配置表损坏')) };
    const svc = new CrawlerService(prisma as never, appConfig as never);
    const res = await svc.evaluate({ path: '/wp-login.php', reqHeaders: BROWSER_HEADERS, respStatus: 999 });
    expect(res.score).toBeGreaterThan(0);
  });

  it('invalidateOptions 后立即读到新配置（设置保存即时生效）', async () => {
    const prisma = { crawlerPathMark: { findMany: vi.fn().mockResolvedValue([]) } };
    const appConfig = { get: vi.fn().mockResolvedValue({ crawlerConfig: '' }) };
    const svc = new CrawlerService(prisma as never, appConfig as never);
    const row = { path: '/api/x', reqHeaders: BROWSER_HEADERS, respStatus: 404 };
    const before = await svc.evaluate(row);
    appConfig.get.mockResolvedValue({ crawlerConfig: JSON.stringify({ statusPoints: { '404': 90 } }) });
    // 5s TTL 内不失效就读不到新值
    expect((await svc.evaluate(row)).score).toBe(before.score);
    svc.invalidateOptions();
    expect((await svc.evaluate(row)).score).toBeGreaterThan(before.score);
  });

  it('不传 AppConfigService（老构造方式）仍可工作', async () => {
    const prisma = { crawlerPathMark: { findMany: vi.fn().mockResolvedValue([]) } };
    const svc = new CrawlerService(prisma as never);
    const res = await svc.evaluate({ path: '/api/x', reqHeaders: BROWSER_HEADERS });
    expect(res.score).toBe(0);
  });
});

// ---------------------------------------------------------------- 2b. IDC 特征

describe('抽检 2b：数据中心 IP 特征补全', () => {
  it('关键词表覆盖主流云厂商 / IDC / 匿名出口 / 中文机房词', () => {
    for (const token of ['alibaba', 'aliyun', 'tencent', 'huawei', 'digitalocean', 'vultr', 'ovh', 'hetzner', 'vpn', 'tor exit', '数据中心', '机房']) {
      expect(IDC_TOKENS).toContain(token);
    }
    expect(IDC_TOKENS.length).toBeGreaterThan(60);
  });

  it('org 命中也算数据中心（云厂商常把机房写进 org 而不是 isp）', () => {
    const m = matchIdcNetwork({ isp: 'China Telecom', org: 'Alibaba Cloud (Singapore)', asn: null });
    expect(m.hit).toBe(true);
    expect(m.field).toBe('org');
    // 关键词表里「通用机房词」排在厂商名之前，先命中 cloud 也算命中——只断言确实命中了表内词
    expect(IDC_TOKENS).toContain(m.token);
    expect(['cloud', 'alibaba']).toContain(m.token);
  });

  it('asn 命中也算数据中心', () => {
    const m = matchIdcNetwork({ isp: '', org: '', asn: 'AS14061 DigitalOcean, LLC' });
    expect(m.hit).toBe(true);
    expect(m.field).toBe('asn');
  });

  it('三个字段都没命中时如实返回未命中，并带上可展示的文本', () => {
    const m = matchIdcNetwork({ isp: 'China Mobile', org: 'China Mobile', asn: 'AS9808' });
    expect(m.hit).toBe(false);
    expect(m.text).toBe('China Mobile');
  });

  it('isIdcIsp 兼容旧引用，仍只吃 isp 文本', () => {
    expect(isIdcIsp('DigitalOcean, LLC')).toBe(true);
    expect(isIdcIsp('China Telecom')).toBe(false);
    expect(isIdcIsp(null)).toBe(false);
  });

  // v0.11.8.1：属地改 ip2region 本地库后，isp 字段变成中文（阿里 / 腾讯 / 华为…），
  // 上面那批英文厂商名一个都命中不了 —— 国内机房 IP 的 IDC 维度会恒为 0。
  it('中文厂商名也算数据中心（ip2region 的 isp 是中文）', () => {
    for (const isp of ['阿里', '腾讯', '华为云', '百度智能云', '金山云', '京东云', '火山引擎', '青云', '世纪互联', '网宿']) {
      expect(matchIdcNetwork({ isp, org: isp, asn: null }).hit).toBe(true);
    }
    // 对照：真实运营商不该被判成机房（否则普通用户 IP 全被抬高爬虫分）
    expect(matchIdcNetwork({ isp: '中国移动', org: '中国移动', asn: 'AS9808' }).hit).toBe(false);
    expect(matchIdcNetwork({ isp: '中国电信', org: '中国电信', asn: null }).hit).toBe(false);
  });

  it('评分里 ipRange 维度因 org 命中而得分', () => {
    const base = evaluateCrawler({ path: '/api/x', reqHeaders: BROWSER_HEADERS, ipIsp: 'China Telecom' });
    const idc = evaluateCrawler({
      path: '/api/x',
      reqHeaders: BROWSER_HEADERS,
      ipIsp: 'China Telecom',
      ipOrg: 'Alibaba Cloud',
    });
    const hitOf = (r: typeof base): boolean =>
      (JSON.parse(r.hitsText) as { ipRange: { hit: boolean } }).ipRange.hit;
    expect(hitOf(base)).toBe(false);
    expect(hitOf(idc)).toBe(true);
    expect(idc.score).toBeGreaterThan(base.score);
  });
});

// ---------------------------------------------------------------- 3. 蜘蛛图

describe('抽检 3：蜘蛛图低分不再渲染错乱', () => {
  it('七维全未命中时多边形仍是可辨认的七边形（不塌成点）', () => {
    const ratios = radarRatios(crawlerRadarPoints(parseCrawlerHits('{}')));
    expect(ratios).toHaveLength(7);
    expect(ratios.every((r) => r >= RADAR_MIN_RATIO)).toBe(true);
    expect(new Set(ratios).size).toBe(1);
  });

  it('部分维度高分时，未命中维仍保留下限（点线不错位）', () => {
    const hits = parseCrawlerHits(
      JSON.stringify({ response: { hit: true, evidence: '999' }, ua: { hit: true, evidence: 'bot' } }),
    );
    const points = crawlerRadarPoints(hits);
    const ratios = radarRatios(points);
    for (let i = 0; i < ratios.length; i++) {
      // 多边形用的半径与顶点用的半径同源，顶点不会飘到多边形外
      expect(ratios[i]).toBeGreaterThanOrEqual(RADAR_MIN_RATIO);
      expect(ratios[i]).toBeLessThanOrEqual(1);
    }
    expect(Math.max(...ratios)).toBe(1);
  });

  it('非法 ratio（NaN / 越界）被夹紧，不产生坏坐标', () => {
    const ratios = radarRatios([
      { key: 'response', labelKey: '', shortKey: '', hit: false, evidence: '', score: 0, weight: 40, ratio: Number.NaN },
      { key: 'body', labelKey: '', shortKey: '', hit: true, evidence: '', score: 999, weight: 15, ratio: 12 },
    ]);
    expect(ratios[0]).toBe(RADAR_MIN_RATIO);
    expect(ratios[1]).toBe(1);
  });

  it('老数据 / 脏数据不 throw，仍是 7 个点', () => {
    for (const raw of [null, undefined, '', '{bad json', '[]', '{"response":"x"}']) {
      expect(crawlerRadarPoints(parseCrawlerHits(raw))).toHaveLength(7);
    }
  });
});

// ---------------------------------------------------------------- 4. 筛选器与默认全量

describe('抽检 4：筛选器补齐 + 默认显示所有流量', () => {
  it('按流量 ID 精确筛选', () => {
    expect(buildTrafficWhere({ id: '  abc123  ' }).id).toBe('abc123');
    expect(buildTrafficWhere({ id: '   ' }).id).toBeUndefined();
  });

  it('按来源 IP / 站点筛选（contains）', () => {
    const where = buildTrafficWhere({ clientIp: ' 203.0.113 ', siteName: ' 商城 ' });
    expect(where.clientIp).toEqual({ contains: '203.0.113' });
    expect(where.siteName).toEqual({ contains: '商城' });
  });

  it('ID / IP / 站点与既有条件共存，互不覆盖', () => {
    const where = buildTrafficWhere({
      id: 'x1',
      clientIp: '1.2.3.4',
      siteName: 's',
      statusPattern: '5xx',
      banned: 'hide',
      fuzzyFields: ['reqBody'],
      fuzzyText: 'k',
    });
    expect(where.id).toBe('x1');
    expect(where.clientIp).toEqual({ contains: '1.2.3.4' });
    expect(where.status).toEqual({ gte: 500, lt: 600 });
    expect(where.OR).toEqual([{ note: null }, { NOT: { note: 'ip_banned' } }]);
    expect(where.AND).toEqual([{ OR: [{ reqBody: { contains: 'k' } }] }]);
  });

  it('默认口径是「全部」：不传 banned 时不生成任何隐藏条件', () => {
    const f = toTrafficFilter({} as never);
    expect(f.banned).toBe('all');
    expect(buildTrafficWhere(f).OR).toBeUndefined();
    expect(buildTrafficWhere(f).note).toBeUndefined();
  });

  it('显式传 only / hide / all 原样透传，非法值落到 all', () => {
    expect(toTrafficFilter({ banned: 'only' } as never).banned).toBe('only');
    expect(toTrafficFilter({ banned: 'hide' } as never).banned).toBe('hide');
    expect(toTrafficFilter({ banned: 'all' } as never).banned).toBe('all');
    expect(toTrafficFilter({ banned: 'bogus' } as never).banned).toBe('all');
  });

  it('v0.11.8：会话页多选查看流量传来的 deviceKeys 能透传并生成 IN 条件', () => {
    // 会话页跳流量页带 ?deviceKeys=k1,k2；此前 GraphQL Input 缺该字段导致查询报错。
    const f = toTrafficFilter({ deviceKeys: ['k1', 'k2'] } as never);
    expect(f.deviceKeys).toEqual(['k1', 'k2']);
    expect(buildTrafficWhere(f).deviceKey).toEqual({ in: ['k1', 'k2'] });
  });

  it('only / hide 语义没被改坏', () => {
    expect(buildTrafficWhere({ banned: 'only' }).note).toBe('ip_banned');
    expect(buildTrafficWhere({ banned: 'hide' }).OR).toEqual([{ note: null }, { NOT: { note: 'ip_banned' } }]);
  });

  it('时间范围仍然生效（from / to → ts 区间）', () => {
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-01T01:00:00Z');
    expect(buildTrafficWhere({ from, to }).ts).toEqual({ gte: from, lte: to });
  });
});

// ---------------------------------------------------------------- 5. 拦截原因

describe('抽检 5：999 / 403 流量的拦截原因', () => {
  it('IP 封禁 → source=ip_banned', () => {
    const r = buildBlockReason({ status: 999, note: 'ip_banned' });
    expect(r?.source).toBe('ip_banned');
  });

  it('WAF 名单拦截 → 带名单/类型/处置方式', () => {
    const r = buildBlockReason({
      status: 999,
      note: 'waf_access',
      wafHit: JSON.stringify({ list: 'blacklist', kind: 'country', action: 'block', method: 'status403', ruleId: 'w1' }),
    });
    expect(r?.source).toBe('waf_access');
    expect(r?.method).toBe('status403');
    expect(r?.waf?.list).toBe('blacklist');
    expect(r?.ruleId).toBe('w1');
  });

  it('WAF 白名单放行（action=allow）不算拦截', () => {
    expect(
      buildBlockReason({ status: 200, note: 'waf_access', wafHit: JSON.stringify({ list: 'whitelist', action: 'allow' }) }),
    ).toBeNull();
  });

  it('设备封禁 → source=device_banned', () => {
    expect(buildBlockReason({ status: 0, note: 'device_banned' })?.source).toBe('device_banned');
  });

  it('drop 规则 → source=rule_drop 且带规则 id', () => {
    const r = buildBlockReason({ status: 999, note: 'drop:r1', errorType: 'dropped' });
    expect(r?.source).toBe('rule_drop');
    expect(r?.ruleId).toBe('r1');
    expect(r?.method).toBe('drop');
  });

  it('errorType=dropped 但没有 note → 回退 matchedRuleId', () => {
    const r = buildBlockReason({ status: 999, note: null, errorType: 'dropped', matchedRuleId: 'r9' });
    expect(r?.source).toBe('rule_drop');
    expect(r?.ruleId).toBe('r9');
  });

  it('999 但没有任何线索 → 如实标为未知，不编造原因', () => {
    const r = buildBlockReason({ status: 999, note: null });
    expect(r?.source).toBe('unknown');
    expect(r?.reason).toBeNull();
  });

  it('普通流量不返回拦截原因', () => {
    expect(buildBlockReason({ status: 200, note: null })).toBeNull();
    expect(buildBlockReason({ status: 404, note: null })).toBeNull();
    expect(isBlockedRow({ status: 200 })).toBe(false);
  });

  it('wafHit 脏数据不 throw', () => {
    expect(parseWafHit('{bad')).toBeNull();
    expect(parseWafHit('[]')).toBeNull();
    expect(parseWafHit(null)).toBeNull();
    expect(buildBlockReason({ status: 999, note: 'waf_access', wafHit: '{bad' })?.source).toBe('waf_access');
  });

  it('前端解析容错：空 / 非法 / 越界值都退化成安全结构', () => {
    expect(webBlock.parseBlockReason(null)).toBeNull();
    expect(webBlock.parseBlockReason('{bad')).toBeNull();
    expect(webBlock.parseBlockReason('[]')).toBeNull();
    const parsed = webBlock.parseBlockReason(JSON.stringify({ source: 'nope', method: 'weird', active: 'yes' }));
    expect(parsed?.source).toBe('unknown');
    expect(parsed?.method).toBeNull();
    expect(parsed?.active).toBeNull();
  });

  it('前端能完整解析后端结构', () => {
    const parsed = webBlock.parseBlockReason(
      JSON.stringify({
        source: 'ip_banned',
        method: 'drop',
        reason: '恶意爬取',
        ruleId: null,
        ruleName: null,
        waf: null,
        expiresAt: '2026-12-31T00:00:00.000Z',
        active: true,
        note: 'ip_banned',
      }),
    );
    expect(parsed?.source).toBe('ip_banned');
    expect(parsed?.reason).toBe('恶意爬取');
    expect(parsed?.active).toBe(true);
  });
});

// ---------------------------------------------------------------- 6. 评分参数规范化没被改坏

describe('抽检 6：设置参数规范化仍安全', () => {
  it('空 / 非法 JSON 回退默认', () => {
    expect(normalizeCrawlerOptions('').enabled).toBe(true);
    expect(normalizeCrawlerOptions('{bad').enabled).toBe(true);
    expect(normalizeCrawlerOptions('[]').enabled).toBe(true);
  });

  it('越界值被夹紧，不会把分数算飞', () => {
    const o = normalizeCrawlerOptions(JSON.stringify({ highThreshold: 9999, mediumThreshold: -5, weights: { response: 9999 } }));
    expect(o.highThreshold).toBeLessThanOrEqual(100);
    expect(o.mediumThreshold).toBeGreaterThanOrEqual(1);
    expect(o.weights.response).toBeLessThanOrEqual(100);
  });

  it('mediumThreshold 不会超过 highThreshold', () => {
    const o = normalizeCrawlerOptions(JSON.stringify({ highThreshold: 30, mediumThreshold: 90 }));
    expect(o.mediumThreshold).toBeLessThanOrEqual(o.highThreshold);
  });
});
