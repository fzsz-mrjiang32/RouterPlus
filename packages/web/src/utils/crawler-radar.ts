/**
 * 爬虫七维解析与雷达图数据映射（纯函数，无 DOM / 无 i18n 依赖）。
 *
 * 后端 CRAWLER_WEIGHTS 合计 100：response40 / body15 / request20 / ua10 /
 * behavior8 / ipRange4 / geo3。前端这里保持同一口径；request 的三维子项
 * 按 40/35/25 等比缩放到 20（与后端 evaluateCrawler 一致）。
 * v0.8 老数据只有顶层 path/header/cors 镜像，request 缺失时回退镜像。
 */

import type { CrawlerDimensionHit, CrawlerHits, CrawlerRequestHits } from '../types';

export const CRAWLER_DIMENSION_KEYS = [
  'response',
  'body',
  'request',
  'ua',
  'behavior',
  'ipRange',
  'geo',
] as const;

export type CrawlerDimensionKey = (typeof CRAWLER_DIMENSION_KEYS)[number];

/** 前端镜像的后端权重（与 CRAWLER_WEIGHTS 保持一致） */
export const CRAWLER_DIMENSION_WEIGHTS: Record<CrawlerDimensionKey, number> = {
  response: 40,
  body: 15,
  request: 20,
  ua: 10,
  behavior: 8,
  ipRange: 4,
  geo: 3,
};

const LEGACY_REQUEST_WEIGHTS = { path: 40, header: 35, cors: 25 } as const;
const LEGACY_REQUEST_TOTAL = 100;

export const EMPTY_HIT: CrawlerDimensionHit = { hit: false, evidence: '' };

/** 容错解析单维：任何非对象/缺字段都归一成 {hit:false, evidence:''} */
export function parseCrawlerHit(value: unknown): CrawlerDimensionHit {
  if (!value || typeof value !== 'object') return { ...EMPTY_HIT };
  const obj = value as Partial<CrawlerDimensionHit>;
  return {
    hit: obj.hit === true,
    evidence: typeof obj.evidence === 'string' ? obj.evidence : '',
  };
}

/** 解析 crawlerHits JSON 文本为七维（缺失维补空，request 回退 v0.8 镜像） */
export function parseCrawlerHits(raw: string | null | undefined): CrawlerHits {
  let value: Partial<CrawlerHits> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        value = parsed as Partial<CrawlerHits>;
      }
    } catch {
      value = {};
    }
  }
  const legacyPath = parseCrawlerHit(value.path);
  const legacyHeader = parseCrawlerHit(value.header);
  const legacyCors = parseCrawlerHit(value.cors);
  const rawRequest = (value.request ?? {}) as CrawlerRequestHits;
  const request: CrawlerRequestHits = {
    path: value.request ? parseCrawlerHit(rawRequest.path) : legacyPath,
    header: value.request ? parseCrawlerHit(rawRequest.header) : legacyHeader,
    cors: value.request ? parseCrawlerHit(rawRequest.cors) : legacyCors,
  };
  return {
    response: parseCrawlerHit(value.response),
    body: parseCrawlerHit(value.body),
    request,
    ua: parseCrawlerHit(value.ua),
    behavior: parseCrawlerHit(value.behavior),
    ipRange: parseCrawlerHit(value.ipRange),
    geo: parseCrawlerHit(value.geo),
    // 镜像保留，供旧渲染路径/排障使用
    path: legacyPath,
    header: legacyHeader,
    cors: legacyCors,
  };
}

export interface CrawlerRadarPoint {
  key: CrawlerDimensionKey;
  /** i18n 全名 key（明细列表用） */
  labelKey: string;
  /** i18n 短名 key（雷达图顶点用） */
  shortKey: string;
  hit: boolean;
  evidence: string;
  /** 本维得分（0~weight） */
  score: number;
  weight: number;
  /** 0~1，雷达图半径比例 */
  ratio: number;
}

/** request 三维按比例缩放到 20 分（与后端 requestScore 同口径） */
export function requestDimensionScore(request: CrawlerRequestHits | undefined): number {
  const path = parseCrawlerHit(request?.path);
  const header = parseCrawlerHit(request?.header);
  const cors = parseCrawlerHit(request?.cors);
  const legacy =
    (path.hit ? LEGACY_REQUEST_WEIGHTS.path : 0) +
    (header.hit ? LEGACY_REQUEST_WEIGHTS.header : 0) +
    (cors.hit ? LEGACY_REQUEST_WEIGHTS.cors : 0);
  return Math.round((legacy / LEGACY_REQUEST_TOTAL) * CRAWLER_DIMENSION_WEIGHTS.request * 10) / 10;
}

/** request 明细证据：命中子项拼接（雷达图/列表共用） */
export function requestDimensionEvidence(request: CrawlerRequestHits | undefined): string {
  const parts: string[] = [];
  for (const key of ['path', 'header', 'cors'] as const) {
    const hit = parseCrawlerHit(request?.[key]);
    if (hit.hit && hit.evidence) parts.push(hit.evidence);
  }
  return parts.join('；');
}

/** 七维雷达点：固定 7 个点，缺失维 ratio=0（不会漏点/错位） */
export function crawlerRadarPoints(hits: CrawlerHits): CrawlerRadarPoint[] {
  return CRAWLER_DIMENSION_KEYS.map((key) => {
    const weight = CRAWLER_DIMENSION_WEIGHTS[key];
    const hit = key === 'request'
      ? [hits.request?.path, hits.request?.header, hits.request?.cors].some((v) => parseCrawlerHit(v).hit)
      : parseCrawlerHit(hits[key]).hit;
    const score = key === 'request' ? requestDimensionScore(hits.request) : (hit ? weight : 0);
    return {
      key,
      labelKey: `crawler.dim.${key}`,
      shortKey: `crawler.dimShort.${key}`,
      hit,
      evidence: key === 'request'
        ? requestDimensionEvidence(hits.request)
        : parseCrawlerHit(hits[key]).evidence,
      score,
      weight,
      ratio: Math.max(0, Math.min(1, score / weight)),
    };
  });
}

/**
 * v0.11.7：雷达图半径下限。
 *
 * 历史问题：数据多边形用原始 ratio（未命中维 = 0 → 塌到圆心），顶点却用 max(0.04, ratio)，
 * 于是「多个维度低分」时多边形退化成一条线/一个点，圆点还飘在多边形外面，看起来像渲染错乱。
 * 现在多边形与顶点共用同一个下限，保证：
 *   1. 七个顶点始终构成一个可辨认的七边形（不会自交/塌成点）；
 *   2. 顶点圆点一定落在多边形上（点线不再错位）。
 */
export const RADAR_MIN_RATIO = 0.08;

/** 雷达图实际使用的半径比例（多边形与顶点共用，带下限与 0~1 夹紧） */
export function radarRatios(points: readonly CrawlerRadarPoint[]): number[] {
  return points.map((p) => {
    const raw = Number.isFinite(p.ratio) ? p.ratio : 0;
    return Math.min(1, Math.max(RADAR_MIN_RATIO, raw));
  });
}
