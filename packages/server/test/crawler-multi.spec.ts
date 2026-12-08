import { describe, expect, it } from 'vitest';
import {
  ANTIBOT_BODY_TOKENS,
  ANTIBOT_HARD_STATUSES,
  CRAWLER_WEIGHTS,
  evaluateCrawler,
  matchAntibotBodyToken,
} from '../src/traffic/crawler.service';

const BROWSER = JSON.stringify({ 'user-agent': 'Mozilla/5.0 Chrome/120 Safari/537.36', 'accept-language': 'zh', origin: 'https://x.com', 'sec-fetch-mode': 'cors' });

/** 权重表合计恒为 100（架构 §A.7），防止后续调权改破总分 */
describe('CRAWLER_WEIGHTS 权重表', () => {
  it('六维权重合计 100', () => {
    const total =
      CRAWLER_WEIGHTS.response +
      CRAWLER_WEIGHTS.body +
      CRAWLER_WEIGHTS.request +
      CRAWLER_WEIGHTS.ua +
      CRAWLER_WEIGHTS.behavior +
      CRAWLER_WEIGHTS.ipRange +
      CRAWLER_WEIGHTS.geo;
    expect(total).toBe(100);
  });

  it('硬底响应码集合 {999,521,530}；软集合 {403,429,503,412}', () => {
    expect([...ANTIBOT_HARD_STATUSES].sort((a, b) => a - b)).toEqual([521, 530, 999]);
    for (const s of [403, 429, 503, 412]) {
      expect(ANTIBOT_HARD_STATUSES).not.toContain(s);
    }
  });

  it('反爬关键词清单含 challenge / captcha / 中文特征', () => {
    for (const token of ['challenge', 'captcha', '安全验证', '访问过于频繁']) {
      expect(ANTIBOT_BODY_TOKENS).toContain(token);
    }
  });

  it('响应体只判前 4KB，命中关键词', () => {
    expect(matchAntibotBodyToken('x'.repeat(4200) + 'challenge')).toBeNull();
    expect(matchAntibotBodyToken('please complete the CAPTCHA')).toBe('captcha');
    expect(matchAntibotBodyToken(null)).toBeNull();
  });
});

/** PRD 验收样例：GET /api/v3/site 返回 999 → score≥60 且明细含「响应侧：反爬响应码 999」 */
describe('六维综合评分：999 拦截响应验收', () => {
  it('999 + 正常浏览器请求 → ≥60 且响应维度命中', () => {
    const result = evaluateCrawler({ path: 'api/v3/site', reqHeaders: BROWSER, respStatus: 999, respBody: '{"msg":"ok"}' });
    expect(result.score).toBeGreaterThanOrEqual(60);
    const hits = JSON.parse(result.hitsText);
    expect(hits.response.hit).toBe(true);
    expect(JSON.stringify(hits)).toContain('响应侧：反爬响应码 999');
    expect(result.label).toBe('medium'); // 65 → medium（40–69）
  });

  it('999 + 缺头请求 → 65 硬底（请求侧 12 + UA 10 + 响应 40）', () => {
    const result = evaluateCrawler({ path: 'api/v3/site', reqHeaders: '{"accept":"*/*"}', respStatus: 999 });
    expect(result.score).toBe(65);
    expect(result.label).toBe('medium');
  });

  it('521/530 + challenge 响应体 → 硬底 65 起步，多维度可叠加到更高', () => {
    const base = evaluateCrawler({ path: 'a', reqHeaders: BROWSER, respStatus: 521, respBody: 'js challenge' });
    expect(base.score).toBe(65); // 40+15+8(request=40→8)+... 硬底取 max
    const stacked = evaluateCrawler(
      {
        path: 'wp-admin',
        reqHeaders: '{"user-agent":"curl/8"}',
        respStatus: 530,
        respBody: 'Captcha page',
        clientIp: '1.1.1.1',
        ipIsp: 'Some Cloud VPS',
        rowGeo: '国外',
      },
      {
        ipStats: new Map([['1.1.1.1', { count: 120, distinctPaths: 110 }]]),
        geoNorm: new Map([['1.1.1.1', '中国']]),
      },
    );
    // 请求侧 20 + UA 10 + 行为 8 + IDC 4 + 地理 3 + 响应 40 + 体 15 = 100
    expect(stacked.score).toBe(100);
    expect(stacked.label).toBe('high');
  });
});
