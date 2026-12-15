import { describe, expect, it } from 'vitest';
import {
  CRAWLER_DIMENSION_KEYS,
  CRAWLER_DIMENSION_WEIGHTS,
  crawlerRadarPoints,
  parseCrawlerHits,
  requestDimensionScore,
} from '../../web/src/utils/crawler-radar';

/**
 * web 包没有单测框架（package.json test = echo），但雷达映射是纯函数，
 * 因此借用 server 的 vitest 直接覆盖它，保证七维 parse / 点数 / 权重映射有回归。
 */
describe('v0.9.6 前端七维 parse 兼容缺失', () => {
  it('v0.9.8 老数据只有三维镜像时回退到 request', () => {
    const hits = parseCrawlerHits(
      JSON.stringify({
        path: { hit: true, evidence: '老路径命中' },
        header: { hit: false, evidence: '老头未命中' },
        cors: { hit: true, evidence: '老 CORS 命中' },
      }),
    );
    expect(hits.request?.path?.hit).toBe(true);
    expect(hits.request?.header?.hit).toBe(false);
    expect(hits.request?.cors?.hit).toBe(true);
    expect(hits.response?.hit).toBe(false);
    expect(hits.geo?.hit).toBe(false);
  });

  it('七维新数据存在时不使用三维镜像覆盖', () => {
    const hits = parseCrawlerHits(
      JSON.stringify({
        response: { hit: true, evidence: '999' },
        request: { path: { hit: true, evidence: '库' }, header: { hit: false, evidence: '' }, cors: { hit: false, evidence: '' } },
        path: { hit: false, evidence: '旧镜像' },
      }),
    );
    expect(hits.response?.evidence).toBe('999');
    expect(hits.request?.path?.evidence).toBe('库');
    expect(hits.path?.evidence).toBe('旧镜像');
  });

  it('null / 非法 JSON / 缺字段都归一成空命中，不 throw', () => {
    for (const raw of [null, undefined, '', '{bad json']) {
      const hits = parseCrawlerHits(raw);
      expect(crawlerRadarPoints(hits)).toHaveLength(7);
      expect(crawlerRadarPoints(hits).every((p) => !p.hit && p.ratio === 0)).toBe(true);
    }
  });
});

describe('v0.9.6 雷达点数与数据映射', () => {
  it('固定 7 个点，权重合计 100，顺序与后端一致', () => {
    expect(CRAWLER_DIMENSION_KEYS).toEqual([
      'response',
      'body',
      'request',
      'ua',
      'behavior',
      'ipRange',
      'geo',
    ]);
    expect(Object.values(CRAWLER_DIMENSION_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('每维 ratio = score/weight，命中顶点 ratio=1', () => {
    const hits = parseCrawlerHits(
      JSON.stringify({
        response: { hit: true, evidence: '999' },
        body: { hit: false, evidence: '' },
        request: { path: { hit: true, evidence: '库' }, header: { hit: true, evidence: 'UA' }, cors: { hit: false, evidence: '' } },
        ua: { hit: false, evidence: '' },
        behavior: { hit: true, evidence: '高频' },
        ipRange: { hit: false, evidence: '' },
        geo: { hit: false, evidence: '' },
      }),
    );
    const points = crawlerRadarPoints(hits);
    expect(points).toHaveLength(7);
    expect(points[0].ratio).toBe(1); // response 40/40
    expect(points[1].ratio).toBe(0); // body
    expect(points[2].score).toBe(15); // request (40+35)/100*20 = 15
    expect(points[2].ratio).toBe(0.75);
    expect(points[2].hit).toBe(true);
    expect(points[4].ratio).toBe(1); // behavior 8/8
    expect(points[6].ratio).toBe(0); // geo
    expect(requestDimensionScore(hits.request)).toBe(15);
  });

  it('三维全命中时 request 封顶 20 分', () => {
    const hits = parseCrawlerHits(
      JSON.stringify({
        request: { path: { hit: true, evidence: '' }, header: { hit: true, evidence: '' }, cors: { hit: true, evidence: '' } },
      }),
    );
    expect(requestDimensionScore(hits.request)).toBe(20);
    expect(crawlerRadarPoints(hits)[2].ratio).toBe(1);
  });
});
