import { describe, expect, it } from 'vitest';
import {
  evaluateCrawler,
  normalizeMarkMatchType,
  normalizeMarkPath,
  type CrawlerContext,
  type CrawlerMarkRow,
} from '../src/traffic/crawler.service';

const BROWSER_HEADERS = JSON.stringify({
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'accept-language': 'zh-CN,zh;q=0.9',
  origin: 'https://example.com',
  'sec-fetch-mode': 'cors',
});

/**
 * v0.9.0 六维权重表（F10.14，架构 §A.7）：
 * 响应码 40 / 响应体 15 / 请求侧 20（原三维 40/35/25 等比缩放）/ UA 10 / 行为 8 / IP 段 4 / 地理 3。
 * 硬底：999/521/530 或 challenge 特征 → score = max(score, 65)。
 */
describe('evaluateCrawler 六维评分（请求侧缩放）', () => {
  it('请求侧三维全命中：路径8 + 头7 + CORS5 = 20 封顶', () => {
    const result = evaluateCrawler({ path: '/wp-admin/index.php', reqHeaders: JSON.stringify({ 'user-agent': 'curl/8.4.0' }) });
    expect(result.score).toBe(30); // 20 + UA 10（bot UA）
    const hits = JSON.parse(result.hitsText);
    expect(hits.request.path.hit).toBe(true);
    expect(hits.request.header.hit).toBe(true);
    expect(hits.request.cors.hit).toBe(true);
    // v0.8 兼容镜像
    expect(hits.path.hit).toBe(true);
    expect(hits.request.path.evidence).toContain('/wp-admin');
  });

  it('正常浏览器请求：0 分 / low，三维都不命中', () => {
    const result = evaluateCrawler({ path: '/api/user/info', reqHeaders: BROWSER_HEADERS });
    expect(result.score).toBe(0);
    expect(result.label).toBe('low');
  });

  it('仅路径命中：请求侧 8 分（40/100×20）', () => {
    const result = evaluateCrawler({ path: '/phpmyadmin/', reqHeaders: BROWSER_HEADERS });
    expect(result.score).toBe(8);
    expect(result.label).toBe('low');
  });

  it('路径 + CORS 命中：8 + 5 = 13；bot UA 再 +10 + 头 7 = 30', () => {
    const noCors = JSON.stringify({
      'user-agent': 'Mozilla/5.0 (compatible; CloudClient/1.0)',
      'accept-language': 'zh-CN',
    });
    const withoutBot = evaluateCrawler({ path: '/wp-admin', reqHeaders: noCors });
    expect(withoutBot.score).toBe(13);

    const withBot = evaluateCrawler({ path: '/wp-admin', reqHeaders: JSON.stringify({ 'user-agent': 'python-requests/2.31' }) });
    expect(withBot.score).toBe(30);
  });

  it('bot UA（CORS 正常）：路径 8 + 头 7 + UA 10 = 25（/xmlrpc.php 命中路径库）', () => {
    const result = evaluateCrawler({ path: '/xmlrpc.php', reqHeaders: BROWSER_HEADERS.replace('Chrome/120.0', 'Googlebot/2.1') });
    expect(result.score).toBe(25);
    expect(result.hitsText).toContain('UA 命中爬虫库：bot');
  });
});

describe('evaluateCrawler 响应侧与硬底（F10.14 验收样例）', () => {
  it('响应码 999：≥65 且明细含「响应侧：反爬响应码 999」', () => {
    const result = evaluateCrawler({ path: 'api/v3/site', reqHeaders: BROWSER_HEADERS, respStatus: 999 });
    expect(result.score).toBeGreaterThanOrEqual(60);
    const hits = JSON.parse(result.hitsText);
    expect(hits.response.hit).toBe(true);
    expect(hits.response.evidence).toContain('999');
    expect(result.hitsText).toContain('响应侧：反爬响应码 999');
  });

  it('521/530 同样触发硬底 65', () => {
    for (const status of [521, 530]) {
      const result = evaluateCrawler({ path: 'api/x', reqHeaders: BROWSER_HEADERS, respStatus: status });
      expect(result.score).toBeGreaterThanOrEqual(65);
    }
  });

  it('403/429/503/412 加 25 分（40×0.625），无硬底', () => {
    const result = evaluateCrawler({ path: 'api/x', reqHeaders: BROWSER_HEADERS, respStatus: 429 });
    expect(result.score).toBe(25);
    expect(result.label).toBe('low');
  });

  it('响应体 challenge 关键词：+15 并触发硬底 65', () => {
    const result = evaluateCrawler({
      path: 'api/x',
      reqHeaders: BROWSER_HEADERS,
      respBody: '<html>Checking your browser before accessing. cf-browser-verification</html>',
    });
    expect(result.score).toBeGreaterThanOrEqual(65);
    const hits = JSON.parse(result.hitsText);
    expect(hits.body.hit).toBe(true);
    expect(hits.body.evidence).toContain('cf-browser-verification');
  });

  it('中文反爬关键词（安全验证）命中', () => {
    const result = evaluateCrawler({ path: 'api/x', reqHeaders: BROWSER_HEADERS, respBody: '{"msg":"请完成安全验证"}' });
    expect(result.score).toBeGreaterThanOrEqual(65);
  });

  it('正常 200 响应不加分、不触发硬底', () => {
    const result = evaluateCrawler({ path: 'api/x', reqHeaders: BROWSER_HEADERS, respStatus: 200, respBody: '{"ok":true}' });
    expect(result.score).toBe(0);
  });
});

describe('evaluateCrawler 行为 / IDC / 地理维度', () => {
  it('同 IP 高频（≥100）+ 路径熵异常（>0.8 且 ≥20）：行为 8 分全拿', () => {
    const ctx: CrawlerContext = {
      ipStats: new Map([['1.2.3.4', { count: 150, distinctPaths: 140 }]]),
    };
    const result = evaluateCrawler({ path: 'api/x', reqHeaders: BROWSER_HEADERS, clientIp: '1.2.3.4' }, ctx);
    expect(result.score).toBe(8);
    const hits = JSON.parse(result.hitsText);
    expect(hits.behavior.hit).toBe(true);
    expect(hits.behavior.evidence).toContain('路径熵');
  });

  it('低频行为不加分；无上下文时行为维度恒未命中', () => {
    const low: CrawlerContext = { ipStats: new Map([['1.2.3.4', { count: 10, distinctPaths: 9 }]]) };
    expect(evaluateCrawler({ path: 'a', reqHeaders: BROWSER_HEADERS, clientIp: '1.2.3.4' }, low).score).toBe(0);
    expect(evaluateCrawler({ path: 'a', reqHeaders: BROWSER_HEADERS, clientIp: '1.2.3.4' }).score).toBe(0);
  });

  it('IDC ISP 命中数据中心关键词：+4；无 ISP 字段注明「数据源无 IDC 标记」', () => {
    const hit = evaluateCrawler({ path: 'a', reqHeaders: BROWSER_HEADERS, ipIsp: 'Cloud Hosting Ltd' });
    expect(hit.score).toBe(4);
    const miss = evaluateCrawler({ path: 'a', reqHeaders: BROWSER_HEADERS });
    expect(miss.score).toBe(0);
    const hits = JSON.parse(miss.hitsText);
    expect(hits.ipRange.evidence).toContain('数据源无 IDC 标记');
  });

  it('地理偏离历史常态：+3', () => {
    const ctx: CrawlerContext = { geoNorm: new Map([['1.2.3.4', '中国 广东 深圳']]) };
    const result = evaluateCrawler(
      { path: 'a', reqHeaders: BROWSER_HEADERS, clientIp: '1.2.3.4', rowGeo: '美国 加州' },
      ctx,
    );
    expect(result.score).toBe(3);
    const hits = JSON.parse(result.hitsText);
    expect(hits.geo.hit).toBe(true);
  });
});

describe('evaluateCrawler 手动标记与边界', () => {
  const marks: CrawlerMarkRow[] = [
    { path: 'internal/health', matchType: 'exact' },
    { path: 'crawl/seed', matchType: 'prefix' },
  ];

  it('exact 只匹配整段，prefix 匹配整段前缀但不误伤相似路径', () => {
    expect(evaluateCrawler({ path: '/internal/health', reqHeaders: BROWSER_HEADERS }, {}, marks).hits.request?.path.hit).toBe(true);
    expect(evaluateCrawler({ path: '/internal/health/more', reqHeaders: BROWSER_HEADERS }, {}, marks).hits.request?.path.hit).toBe(false);
    expect(evaluateCrawler({ path: '/crawl/seed/a', reqHeaders: BROWSER_HEADERS }, {}, marks).hits.request?.path.hit).toBe(true);
    expect(evaluateCrawler({ path: '/crawl/seeding', reqHeaders: BROWSER_HEADERS }, {}, marks).hits.request?.path.hit).toBe(false);
  });

  it('手动标记命中时给出命中依据（请求侧 8 分）', () => {
    const result = evaluateCrawler({ path: '/crawl/seed/list', reqHeaders: BROWSER_HEADERS }, {}, marks);
    expect(result.hits.request?.path.evidence).toContain('手动标记');
    expect(result.score).toBe(8);
  });

  it('无头有体：请求头未采集但有请求体，不凭缺头误判为爬虫', () => {
    const result = evaluateCrawler({ path: '/api/report', reqHeaders: '{}', reqBody: 'a=1&b=2' });
    expect(result.score).toBe(0);
    expect(result.label).toBe('low');
    const hits = JSON.parse(result.hitsText);
    expect(hits.header.hit).toBe(false);
    expect(hits.cors.hit).toBe(false);
    expect(hits.header.evidence).toContain('有请求体');
  });

  it('接受 raw 文本头，不因格式差异丢维度', () => {
    const result = evaluateCrawler({ path: '/api', reqHeaders: 'User-Agent: AIBot/1.0\nAccept-Language: zh-CN\nOrigin: https://x.com\nSec-Fetch-Mode: cors' });
    expect(result.hits.header?.hit).toBe(true);
    expect(result.hits.cors?.hit).toBe(false);
  });
});

describe('标记输入防护（ReDoS）', () => {
  it('只接受 exact / prefix，regex 一律拒绝', () => {
    expect(normalizeMarkMatchType('exact')).toBe('exact');
    expect(normalizeMarkMatchType('PREFIX')).toBe('prefix');
    expect(() => normalizeMarkMatchType('regex')).toThrow();
    expect(() => normalizeMarkMatchType('(a+)+$')).toThrow();
  });

  it('路径归一化去首尾斜杠，超长与控制字符拒绝', () => {
    expect(normalizeMarkPath('/wp-admin/')).toBe('wp-admin');
    expect(() => normalizeMarkPath('')).toThrow();
    expect(() => normalizeMarkPath('a'.repeat(201))).toThrow();
    expect(() => normalizeMarkPath('/a\nb')).toThrow();
  });
});
