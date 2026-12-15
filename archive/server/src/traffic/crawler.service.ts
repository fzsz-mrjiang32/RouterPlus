import { BadRequestException, ConflictException, Injectable, Optional } from '@nestjs/common';
import type { CrawlerPathMark } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { toJsonText } from '../common/json-field';

/** 单维度命中明细 */
export interface CrawlerDimensionHit {
  hit: boolean;
  evidence: string;
}

/** 请求侧三维明细（原 v0.8 三维归并进请求侧，单项明细保留） */
export interface CrawlerRequestHits {
  path: CrawlerDimensionHit;
  header: CrawlerDimensionHit;
  cors: CrawlerDimensionHit;
}

/** 六维命中明细（JSON 文本落库前的内在结构）。
 * 顶层 path/header/cors 为 v0.8 兼容镜像（前端旧渲染路径对缺失组容错）。 */
export interface CrawlerHits {
  response?: CrawlerDimensionHit;
  body?: CrawlerDimensionHit;
  request?: CrawlerRequestHits;
  ua?: CrawlerDimensionHit;
  behavior?: CrawlerDimensionHit;
  ipRange?: CrawlerDimensionHit;
  geo?: CrawlerDimensionHit;
  /** v0.8 兼容镜像 = request.* */
  path?: CrawlerDimensionHit;
  header?: CrawlerDimensionHit;
  cors?: CrawlerDimensionHit;
}

export type CrawlerLabel = 'high' | 'medium' | 'low';

/** 实时评分结果（不落库） */
export interface CrawlerEvaluation {
  score: number;
  label: CrawlerLabel;
  hits: CrawlerHits;
  /** JSON 文本，沿用 json-field.ts 口径 */
  hitsText: string;
}

/** 标记库最小行（纯函数单测不必构造完整 Prisma 行） */
export interface CrawlerMarkRow {
  path: string;
  matchType: string;
}

export interface CrawlerEvaluateInput {
  path: string;
  reqHeaders: string | Record<string, unknown> | null | undefined;
  /** 仅用于"无头有体"降级：请求头未采集但有 body 时不凭缺头误判 */
  reqBody?: string | null;
  /** 响应码信号（F10.14）：999/521/530 明确反爬拦截 */
  respStatus?: number | null;
  /** 响应体关键词信号（截取前 4KB 判定） */
  respBody?: string | null;
  /** 本行 clientIp（行为/IDC/地理维度需要） */
  clientIp?: string | null;
  /** 本行归属地文本（与 TrafficLog.clientIpGeo 同口径） */
  rowGeo?: string | null;
  /** 本行 IP 归属 ISP/org（来自 ip-geo.lookupGeo().isp；无则恒未命中并注明） */
  ipIsp?: string | null;
  /** v0.11.7：本行归属组织（lookupGeo().org）；云厂商常把「机房」写进 org 而不是 isp */
  ipOrg?: string | null;
  /** v0.11.7：本行 ASN 文本（lookupGeo().asn），如 "AS14061 DigitalOcean" */
  ipAsn?: string | null;
}

/** 按页预取的上下文（TrafficResolver 批量预取，不逐行查库） */
export interface CrawlerContext {
  /** clientIp → 10min 窗口 {count, distinctPaths} */
  ipStats?: Map<string, { count: number; distinctPaths: number }>;
  /** clientIp → 历史主导归属 geo */
  geoNorm?: Map<string, string>;
}

/** 六维权重表（Q8 拍板：常量起步不进设置页；改权重只动这里 + spec） */
export const CRAWLER_WEIGHTS = {
  /** 响应码 */
  response: 40,
  /** 响应体关键词 */
  body: 15,
  /** 请求侧（路径库+头+CORS 归并，封顶） */
  request: 20,
  /** UA 信誉 */
  ua: 10,
  /** 行为（同 IP 频率/路径熵） */
  behavior: 8,
  /** IP 段（IDC） */
  ipRange: 4,
  /** 地理偏离 */
  geo: 3,
} as const;

/** 明确反爬拦截响应码（硬底 +40） */
export const ANTIBOT_HARD_STATUSES: readonly number[] = [999, 521, 530];
/** 强反爬嫌疑响应码（+25） */
export const ANTIBOT_SOFT_STATUSES: readonly number[] = [403, 429, 503, 412];
/** 响应体反爬关键词（大小写不敏感；仅判定前 4KB） */
export const ANTIBOT_BODY_TOKENS: readonly string[] = [
  'challenge',
  'captcha',
  'are you a human',
  'cf-browser-verification',
  'cf_chl',
  '安全验证',
  '访问过于频繁',
  '请完成验证',
  '用户实名',
  '人机验证',
  '滑动验证',
];

/**
 * IDC / 云厂商 / 匿名出口判定关键词（v0.11.7 补全）。
 *
 * 旧实现只有 6 个词（hosting/cloud/data center/datacenter/idc/vps），
 * 真实流量里大量机房 IP 的 isp 字段写的是运营商名（"Alibaba Cloud"、"DigitalOcean"、
 * "Amazon.com"…），旧词表一个都命中不了，IP 段维度几乎恒为 0。
 * 这里按「通用机房词 + 主流云厂商/IDC 服务商 + 匿名出口 + 中文机房词」四组补全，
 * 并同时匹配 isp / org / asn 三个字段（云厂商常把机房写进 org）。
 */
export const IDC_TOKENS: readonly string[] = [
  // —— 通用机房词 ——
  'hosting',
  'hosted',
  'data center',
  'datacenter',
  'data-center',
  'idc',
  'vps',
  'vds',
  'dedicated',
  'colocation',
  'server farm',
  'serverfarm',
  'cloud',
  'cloud computing',
  'cdn',
  'edge network',
  // —— 云厂商 / IDC 服务商 ——
  'amazon',
  'aws',
  'alibaba',
  'aliyun',
  'tencent',
  'huawei',
  'google cloud',
  'google llc',
  'microsoft',
  'azure',
  'digitalocean',
  'linode',
  'vultr',
  'ovh',
  'hetzner',
  'scaleway',
  'contabo',
  'choopa',
  'leaseweb',
  'godaddy',
  'namecheap',
  'oracle',
  'ibm cloud',
  'upcloud',
  'kamatera',
  'netcup',
  'kimsufi',
  'dreamhost',
  'bluehost',
  'hostgator',
  'liquidweb',
  'rackspace',
  'equinix',
  'cogent',
  'm247',
  'datacamp',
  'frantech',
  'buyvm',
  'ramnode',
  'psychz',
  'quadranet',
  'servermania',
  'zenlayer',
  'ucloud',
  'jdcloud',
  'kingsoft',
  'volcengine',
  'tianyi',
  'cloudflare',
  'akamai',
  'fastly',
  'incapsula',
  'sucuri',
  // —— 匿名出口（爬虫常用跳板）——
  'vpn',
  'proxy',
  'tor exit',
  'tor-exit',
  // —— 中文机房词 ——
  '数据中心',
  '机房',
  '云主机',
  '云服务',
  '服务器托管',
  '托管',
  // —— 中文云厂商名（v0.11.8.1：ip2region 本地库的 isp 字段是中文，上面那批英文名一个都命中不了）——
  // 只放厂商名，不放「移动 / 联通 / 电信」这类运营商词：运营商 IP 大量是普通用户，误判成机房会抬高爬虫分。
  '阿里',
  '腾讯',
  '华为',
  '百度',
  '金山',
  '京东',
  '字节',
  '火山',
  '青云',
  '七牛',
  '又拍',
  '网易',
  '世纪互联',
  '光环新网',
  '鹏博士',
  '蓝汛',
  '网宿',
];

/** 兼容旧引用：IDC 关键词表 */
const IDC_ISP_TOKENS: readonly string[] = IDC_TOKENS;

/** 原三维权重（请求侧 20 封顶等比缩放的分母基准） */
const LEGACY_WEIGHT_TOTAL = 40 + 35 + 25;
/** 响应体判定窗口 */
const BODY_SNIFF_LEN = 4096;
/** 行为维度阈值 */
const BEHAVIOR_FREQ_MIN = 100;
const BEHAVIOR_ENTROPY_RATIO = 0.8;
const BEHAVIOR_ENTROPY_MIN_TOTAL = 20;

/** 硬底分：响应码 999/521/530 或响应体 challenge 特征时 score = max(score, 65) */
const HARD_FLOOR_SCORE = 65;

const THRESHOLD_HIGH = 70;
const THRESHOLD_MEDIUM = 40;

/**
 * v0.11.4：反爬参数（全部可调）。
 *
 * 为什么做成配置：不同站点「正常业务」的形态差别很大——静态站 404 遍地、
 * API 站 401 常见，固定权重必然误判。这里把权重、阈值、状态码分值、
 * 自动封禁参数全部外置，运营按自己的流量分布调。
 */
export interface CrawlerAutoBanOptions {
  enabled: boolean;
  /** 触发封禁的爬虫分（≥ 该值计一次） */
  score: number;
  /** 统计窗口（分钟） */
  windowMin: number;
  /** 窗口内达到分数的次数阈值 */
  hits: number;
  /** 封禁时长（小时，0=永久） */
  ttlHours: number;
  /** 网段聚合前缀长度（IPv4，0=不聚合） */
  cidrPrefix: number;
  /** 同一网段被封 IP 数达到该值则封整段 */
  cidrMin: number;
  /** 自动封禁处置方式：drop / status403 */
  method: string;
}

export interface CrawlerOptions {
  enabled: boolean;
  highThreshold: number;
  mediumThreshold: number;
  /** 硬底分：命中反爬拦截码 / 挑战特征时的最低分 */
  hardFloor: number;
  weights: Record<keyof typeof CRAWLER_WEIGHTS, number>;
  /** 状态码 → 加分。5xx 默认不配（服务端错误不算访客责任） */
  statusPoints: Record<string, number>;
  autoBan: CrawlerAutoBanOptions;
}

/** 默认状态码分值：4xx 非正常业务状态码加分；5xx 明确排除（521/530 为反爬拦截码例外） */
export const DEFAULT_STATUS_POINTS: Record<string, number> = {
  '400': 10,
  '401': 15,
  '403': 25,
  '404': 15,
  '405': 10,
  '406': 10,
  '410': 10,
  '429': 25,
  '999': 40,
  '521': 40,
  '530': 40,
};

export const DEFAULT_CRAWLER_OPTIONS: CrawlerOptions = {
  enabled: true,
  highThreshold: THRESHOLD_HIGH,
  mediumThreshold: THRESHOLD_MEDIUM,
  hardFloor: HARD_FLOOR_SCORE,
  weights: { ...CRAWLER_WEIGHTS },
  statusPoints: { ...DEFAULT_STATUS_POINTS },
  autoBan: {
    enabled: false,
    score: 85,
    windowMin: 10,
    hits: 3,
    ttlHours: 24,
    cidrPrefix: 24,
    cidrMin: 3,
    method: 'drop',
  },
};

/** 5xx 里允许加分的反爬拦截码（其余 5xx 一律不计分） */
const ANTIBOT_5XX = new Set([521, 530]);

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 解析 / 规范化 crawlerConfig JSON。
 * 任何非法值回退默认；5xx（除 521/530）强制剔除，保证「500 不加分」这条硬规则。
 */
export function normalizeCrawlerOptions(raw: string | null | undefined): CrawlerOptions {
  const base: CrawlerOptions = {
    ...DEFAULT_CRAWLER_OPTIONS,
    weights: { ...DEFAULT_CRAWLER_OPTIONS.weights },
    statusPoints: { ...DEFAULT_CRAWLER_OPTIONS.statusPoints },
    autoBan: { ...DEFAULT_CRAWLER_OPTIONS.autoBan },
  };
  if (!raw) return base;
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
    parsed = value as Record<string, unknown>;
  } catch {
    return base;
  }
  if (typeof parsed.enabled === 'boolean') base.enabled = parsed.enabled;
  base.highThreshold = clampInt(parsed.highThreshold, 1, 100, base.highThreshold);
  base.mediumThreshold = clampInt(parsed.mediumThreshold, 1, 100, base.mediumThreshold);
  if (base.mediumThreshold > base.highThreshold) base.mediumThreshold = base.highThreshold;
  base.hardFloor = clampInt(parsed.hardFloor, 0, 100, base.hardFloor);

  if (parsed.weights && typeof parsed.weights === 'object') {
    const w = parsed.weights as Record<string, unknown>;
    for (const key of Object.keys(base.weights) as Array<keyof typeof CRAWLER_WEIGHTS>) {
      base.weights[key] = clampInt(w[key], 0, 100, base.weights[key]);
    }
  }

  if (parsed.statusPoints && typeof parsed.statusPoints === 'object') {
    const points: Record<string, number> = {};
    for (const [code, value] of Object.entries(parsed.statusPoints as Record<string, unknown>)) {
      const status = Number(code);
      if (!Number.isInteger(status) || status < 100 || status > 999) continue;
      // 硬规则：5xx 不计分，反爬拦截码除外
      if (status >= 500 && status <= 599 && !ANTIBOT_5XX.has(status)) continue;
      const score = clampInt(value, 0, 100, 0);
      if (score > 0) points[String(status)] = score;
    }
    base.statusPoints = points;
  }

  if (parsed.autoBan && typeof parsed.autoBan === 'object') {
    const a = parsed.autoBan as Record<string, unknown>;
    base.autoBan = {
      enabled: a.enabled === true,
      score: clampInt(a.score, 1, 100, base.autoBan.score),
      windowMin: clampInt(a.windowMin, 1, 1440, base.autoBan.windowMin),
      hits: clampInt(a.hits, 1, 1000, base.autoBan.hits),
      ttlHours: clampInt(a.ttlHours, 0, 8760, base.autoBan.ttlHours),
      cidrPrefix: clampInt(a.cidrPrefix, 0, 32, base.autoBan.cidrPrefix),
      cidrMin: clampInt(a.cidrMin, 1, 1000, base.autoBan.cidrMin),
      method: a.method === 'status403' ? 'status403' : 'drop',
    };
  }
  return base;
}

/** 内置爬虫/扫描路径（不带前导 /） */
const BUILTIN_CRAWLER_PATHS: readonly string[] = [
  'wp-admin',
  'wp-login.php',
  'xmlrpc.php',
  'phpmyadmin',
  'adminer.php',
  '.git',
  '.env',
  '.svn',
  'cgi-bin',
  'actuator',
  'solr',
  'boaform',
];

/**
 * 爬虫 UA 关键词。用固定字符串 includes 而非用户可控正则，
 * 从根上杜绝 ReDoS（标记路径同样只支持 exact/prefix）。
 */
const BOT_UA_TOKENS: readonly string[] = [
  'bot',
  'crawler',
  'spider',
  'scrapy',
  'curl',
  'wget',
  'python',
  'go-http-client',
  'headless',
  'phantomjs',
  'selenium',
  'libwww',
  'postmanruntime',
  'axios',
  'java/',
];

/** 去掉首尾斜杠并转小写，与规则 matchPath 的 normalizePath 口径一致 */
function normalizeCrawlerPath(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 请求头 → 小写键映射；兼容 JSON 文本与原始 "Key: Value" 文本 */
function parseHeaders(raw: CrawlerEvaluateInput['reqHeaders']): Record<string, string> {
  if (raw && typeof raw === 'object') {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      out[key.toLowerCase()] = value === null || value === undefined ? '' : String(value);
    }
    return out;
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        out[key.toLowerCase()] = value === null || value === undefined ? '' : String(value);
      }
      return out;
    }
  } catch {
    // 非 JSON：按 raw 头逐行解析
  }
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

function hasSecFetchHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => k.startsWith('sec-fetch-'));
}

function isBrowserUa(ua: string): boolean {
  return ua.includes('mozilla/') && ['chrome/', 'safari/', 'firefox/', 'edg/'].some((token) => ua.includes(token));
}

/** 判定响应体前 4KB 是否命中反爬关键词 */
export function matchAntibotBodyToken(respBody: string | null | undefined): string | null {
  if (typeof respBody !== 'string' || respBody === '') return null;
  const head = respBody.slice(0, BODY_SNIFF_LEN).toLowerCase();
  return ANTIBOT_BODY_TOKENS.find((token) => head.includes(token.toLowerCase())) ?? null;
}

/** ISP 文本是否命中 IDC 关键词 */
export function isIdcIsp(isp: string | null | undefined): boolean {
  const text = String(isp ?? '').toLowerCase();
  if (!text) return false;
  return IDC_ISP_TOKENS.some((token) => text.includes(token));
}

/** IDC 命中明细：命中哪个字段（isp/org/asn）+ 命中的关键词 + 原始文本 */
export interface IdcMatch {
  hit: boolean;
  /** 命中的字段名（isp / org / asn），未命中为 null */
  field: 'isp' | 'org' | 'asn' | null;
  /** 命中的关键词（原文小写），未命中为 null */
  token: string | null;
  /** 命中的字段原始文本（用于证据展示） */
  text: string;
}

/**
 * v0.11.7：IDC 判定同时看 isp / org / asn 三个字段。
 * 云厂商常把机房信息写进 org（isp 只写「某某电信」），只看 isp 会漏掉一大片机房 IP。
 */
export function matchIdcNetwork(net: {
  isp?: string | null;
  org?: string | null;
  asn?: string | null;
}): IdcMatch {
  const fields: Array<['isp' | 'org' | 'asn', string]> = [
    ['isp', String(net.isp ?? '').trim()],
    ['org', String(net.org ?? '').trim()],
    ['asn', String(net.asn ?? '').trim()],
  ];
  for (const [field, raw] of fields) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    const token = IDC_TOKENS.find((t) => lower.includes(t));
    if (token) return { hit: true, field, token, text: raw };
  }
  const any = fields.find(([, raw]) => raw.length > 0);
  return { hit: false, field: null, token: null, text: any ? any[1] : '' };
}

/**
 * 六维度爬虫特征度评分（纯函数，查询时调用）。
 *
 * 维度（权重表 CRAWLER_WEIGHTS，合计 100）：
 * 1. 响应码 40：999/521/530 → +40；403/429/503/412 → +25
 * 2. 响应体关键词 15：ANTIBOT_BODY_TOKENS 命中
 * 3. 请求侧 20：原路径 40/头 35/CORS 25 等比缩放到 20 封顶
 * 4. UA 信誉 10：UA 缺失/命中爬虫库 +10；UA 与请求头矛盾 +5
 * 5. 行为 8：10min count≥100 +4；distinctPaths/total>0.8 且 total≥20 +4
 * 6. IP 段 4 + 地理偏离 3
 *
 * 硬底规则（验收样例保证）：响应码命中 {999,521,530} 或响应体命中 challenge 特征时
 * score = max(score, 65) —— 999 拦截响应必然 ≥60 且明细含「响应侧：反爬响应码 999」。
 * label 阈值不变（≥70 high / ≥40 medium）。
 */
export function evaluateCrawler(
  input: CrawlerEvaluateInput,
  ctx: CrawlerContext = {},
  marks: readonly CrawlerMarkRow[] = [],
  options: CrawlerOptions = DEFAULT_CRAWLER_OPTIONS,
): CrawlerEvaluation {
  const path = normalizeCrawlerPath(input.path ?? '');
  const headers = parseHeaders(input.reqHeaders);
  const ua = String(headers['user-agent'] ?? '').toLowerCase();
  const hasBody = typeof input.reqBody === 'string' ? input.reqBody.trim().length > 0 : input.reqBody != null;

  // ---- 请求侧（原三维，等比缩放到 20 封顶） ----
  let pathHit: CrawlerDimensionHit = { hit: false, evidence: '路径未命中爬虫路径库' };
  const manual = marks.find((m) => {
    const marked = normalizeCrawlerPath(m.path);
    if (!marked) return false;
    if (m.matchType === 'exact') return path === marked;
    // prefix：整段前缀匹配，避免 /admin 误伤 /administrator
    return path === marked || path.startsWith(`${marked}/`);
  });
  if (manual) {
    pathHit = {
      hit: true,
      evidence: `命中手动标记：${manual.path}（${manual.matchType === 'exact' ? '精确' : '前缀'}）`,
    };
  } else {
    const builtin = BUILTIN_CRAWLER_PATHS.find((p) => path === p || path.startsWith(`${p}/`));
    if (builtin) pathHit = { hit: true, evidence: `命中爬虫路径库：/${builtin}` };
  }

  let headerHit: CrawlerDimensionHit = { hit: false, evidence: '请求头未命中爬虫特征' };
  const bot = BOT_UA_TOKENS.find((token) => ua.includes(token));
  if (bot) {
    headerHit = { hit: true, evidence: `UA 命中爬虫特征：${bot}` };
  } else if (!ua && !hasBody && !headers['accept-language'] && !hasSecFetchHeader(headers)) {
    headerHit = { hit: true, evidence: '缺少 User-Agent / Accept-Language / Sec-Fetch-* 浏览器特征头' };
  } else if (!ua && hasBody) {
    headerHit = { hit: false, evidence: '请求头未采集但有请求体，跳过头特征判定' };
  }

  let corsHit: CrawlerDimensionHit = { hit: false, evidence: 'CORS / Sec-Fetch 特征正常' };
  if (!ua && hasBody) {
    corsHit = { hit: false, evidence: '请求头未采集但有请求体，跳过 CORS 判定' };
  } else if (!headers['origin'] && !headers['sec-fetch-mode'] && !isBrowserUa(ua)) {
    corsHit = { hit: true, evidence: '缺少 Origin / Sec-Fetch-Mode 且 UA 非浏览器' };
  }

  const legacyScore =
    (pathHit.hit ? 40 : 0) + (headerHit.hit ? 35 : 0) + (corsHit.hit ? 25 : 0);
  const requestScore = Math.round((legacyScore / LEGACY_WEIGHT_TOTAL) * options.weights.request * 10) / 10;

  // ---- 维度 1：响应码 ----
  const status = typeof input.respStatus === 'number' ? input.respStatus : null;
  let responseHit: CrawlerDimensionHit = { hit: false, evidence: '响应码未见反爬拦截特征' };
  let responseScore = 0;
  if (status !== null) {
    // v0.11.4：分值来自配置（默认 4xx 加分、5xx 不计分，521/530/999 为反爬拦截码）
    const points = options.statusPoints[String(status)] ?? 0;
    if (points > 0) {
      const hard = ANTIBOT_HARD_STATUSES.includes(status);
      responseHit = {
        hit: true,
        evidence: hard
          ? `响应侧：反爬响应码 ${status}（+${points}）`
          : `响应侧：非正常业务状态码 ${status}（+${points}）`,
      };
      responseScore = Math.min(options.weights.response, points);
    }
  }

  // ---- 维度 2：响应体关键词 ----
  const bodyToken = matchAntibotBodyToken(input.respBody);
  const bodyHit: CrawlerDimensionHit = bodyToken
    ? { hit: true, evidence: `响应体命中反爬关键词：${bodyToken}` }
    : { hit: false, evidence: '响应体未见反爬特征词' };
  const bodyScore = bodyToken ? options.weights.body : 0;

  // ---- 维度 4：UA 信誉 ----
  // 请求头未采集（列表投影/无头有体）时跳过 UA 判定：不凭"缺头"误判为爬虫
  const hasHeaderData = Object.keys(headers).length > 0;
  let uaHit: CrawlerDimensionHit = { hit: false, evidence: 'UA 信誉正常' };
  let uaScore = 0;
  if (!hasHeaderData) {
    uaHit = { hit: false, evidence: '请求头未采集，跳过 UA 判定' };
  } else if (!ua) {
    uaHit = { hit: true, evidence: 'UA 缺失' };
    uaScore = options.weights.ua;
  } else if (bot) {
    uaHit = { hit: true, evidence: `UA 命中爬虫库：${bot}` };
    uaScore = options.weights.ua;
  } else if (isBrowserUa(ua) && !headers['accept-language'] && !hasSecFetchHeader(headers) && !headers['accept']) {
    // 声明浏览器却缺全部浏览器伴生头：UA 与请求头矛盾
    uaHit = { hit: true, evidence: 'UA 声明浏览器但请求头缺少 Accept/Accept-Language/Sec-Fetch 伴生头' };
    uaScore = Math.round(options.weights.ua * 0.5); // 10 → 5
  }

  // ---- 维度 5：行为（同 IP 频率/路径熵） ----
  const ip = String(input.clientIp ?? '').trim();
  const stats = ip ? ctx.ipStats?.get(ip) : undefined;
  let behaviorHit: CrawlerDimensionHit = { hit: false, evidence: '同 IP 行为特征未见异常' };
  let behaviorScore = 0;
  if (stats) {
    if (stats.count >= BEHAVIOR_FREQ_MIN) {
      behaviorHit = { hit: true, evidence: `同 IP 10min 请求 ${stats.count} 次（≥${BEHAVIOR_FREQ_MIN}）` };
      behaviorScore += Math.round(options.weights.behavior * 0.5); // 8 → 4
    }
    if (stats.count >= BEHAVIOR_ENTROPY_MIN_TOTAL && stats.distinctPaths / stats.count > BEHAVIOR_ENTROPY_RATIO) {
      behaviorHit = {
        hit: true,
        evidence: `同 IP 路径熵异常：${stats.distinctPaths}/${stats.count} 路径（扫目录式访问）`,
      };
      behaviorScore += Math.round(options.weights.behavior * 0.5);
    }
  }

  // ---- 维度 6：IP 段（IDC）----
  // v0.11.7：isp / org / asn 三个字段一起判（云厂商常把机房写进 org），关键词表同步补全
  const idc = matchIdcNetwork({ isp: input.ipIsp, org: input.ipOrg, asn: input.ipAsn });
  const ipRangeHit: CrawlerDimensionHit = idc.hit
    ? { hit: true, evidence: `IP 归属命中数据中心特征（${idc.field}：「${idc.token}」）：${idc.text}` }
    : {
        hit: false,
        evidence: idc.text ? 'IP 归属 ISP/组织未见数据中心特征' : '数据源无 IDC 标记（geo 未透出 ISP/组织字段）',
      };
  const ipRangeScore = idc.hit ? options.weights.ipRange : 0;

  // ---- 维度 7：地理偏离 ----
  const dominantGeo = ip ? ctx.geoNorm?.get(ip) : undefined;
  const rowGeo = String(input.rowGeo ?? '').trim();
  let geoHit: CrawlerDimensionHit = { hit: false, evidence: '归属地与历史常态一致（或无历史常态可比较）' };
  let geoScore = 0;
  if (dominantGeo && rowGeo && dominantGeo && rowGeo !== dominantGeo) {
    geoHit = { hit: true, evidence: `归属地偏离历史常态：本次 ${rowGeo} ≠ 常态 ${dominantGeo}` };
    geoScore = options.weights.geo;
  }

  let score =
    responseScore +
    bodyScore +
    requestScore +
    uaScore +
    behaviorScore +
    ipRangeScore +
    geoScore;
  score = Math.min(100, Math.round(score));

  // ---- 硬底规则：999/521/530 或 challenge 特征 → score = max(score, 65) ----
  const hardFloor =
    (status !== null && ANTIBOT_HARD_STATUSES.includes(status)) || bodyToken !== null;
  if (hardFloor) score = Math.max(score, options.hardFloor);

  const label: CrawlerLabel =
    score >= options.highThreshold ? 'high' : score >= options.mediumThreshold ? 'medium' : 'low';
  const hits: CrawlerHits = {
    response: responseHit,
    body: bodyHit,
    request: { path: pathHit, header: headerHit, cors: corsHit },
    ua: uaHit,
    behavior: behaviorHit,
    ipRange: ipRangeHit,
    geo: geoHit,
    // v0.8 兼容镜像
    path: pathHit,
    header: headerHit,
    cors: corsHit,
  };
  return { score, label, hits, hitsText: toJsonText(hits) };
}

/** 路径标记 matchType 白名单；regex 本期禁用（ReDoS 防护） */
export function normalizeMarkMatchType(raw: string | undefined | null): 'exact' | 'prefix' {
  const type = String(raw ?? '').trim().toLowerCase();
  if (type === 'exact' || type === 'prefix') return type;
  throw new BadRequestException({ status: 400, msg: 'matchType 只支持 exact / prefix', data: null });
}

/** 标记路径归一化：不带前导 /、长度 ≤200、禁控制字符 */
export function normalizeMarkPath(raw: string | undefined | null): string {
  const path = normalizeCrawlerPath(String(raw ?? ''));
  if (!path) throw new BadRequestException({ status: 400, msg: '标记路径不能为空', data: null });
  if (path.length > 200) throw new BadRequestException({ status: 400, msg: '标记路径过长（上限 200 字符）', data: null });
  // 控制字符校验为本守卫的刻意行为，关闭 no-control-regex 规则告警
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) throw new BadRequestException({ status: 400, msg: '标记路径含控制字符', data: null });
  return path;
}

/**
 * 智能反爬被关闭时的评分结果：0 分 / 低风险 / 七维全部未命中并注明原因。
 * 保持与 evaluateCrawler 相同的结构，前端无需特判。
 */
export function disabledCrawlerEvaluation(reason = '智能反爬评分已在设置中关闭'): CrawlerEvaluation {
  const miss = (): CrawlerDimensionHit => ({ hit: false, evidence: reason });
  const hits: CrawlerHits = {
    response: miss(),
    body: miss(),
    request: { path: miss(), header: miss(), cors: miss() },
    ua: miss(),
    behavior: miss(),
    ipRange: miss(),
    geo: miss(),
  };
  hits.path = hits.request?.path;
  hits.header = hits.request?.header;
  hits.cors = hits.request?.cors;
  return { score: 0, label: 'low', hits, hitsText: toJsonText(hits) };
}

/**
 * 爬虫特征度服务：标记增删查 + 实时评分。
 * 判定不写代理热路径：@ResolveField 查询时实时计算，标记后历史请求立即重判。
 */
@Injectable()
export class CrawlerService {
  /** 配置短 TTL 缓存：一页流量几十行，不能每行读一次 AppConfig */
  private optionsCache: { at: number; value: CrawlerOptions } | null = null;
  private static readonly OPTIONS_TTL_MS = 5_000;

  constructor(
    private readonly prisma: PrismaService,
    /**
     * v0.11.7：实时评分必须与落库评分同口径——权重/阈值/状态码分值都读设置。
     * Optional：既有单测按位构造 `new CrawlerService(prisma)` 不受影响（回退默认参数）。
     */
    @Optional() private readonly appConfig?: AppConfigService,
  ) {}

  /** 读取并规范化设置页的智能反爬参数（失败回退默认，绝不 throw） */
  private async options(): Promise<CrawlerOptions> {
    const now = Date.now();
    if (this.optionsCache && now - this.optionsCache.at < CrawlerService.OPTIONS_TTL_MS) {
      return this.optionsCache.value;
    }
    let raw = '';
    try {
      raw = (await this.appConfig?.get())?.crawlerConfig ?? '';
    } catch {
      raw = '';
    }
    const value = normalizeCrawlerOptions(raw);
    this.optionsCache = { at: now, value };
    return value;
  }

  /** 配置变更后立即失效（设置页保存后调用） */
  invalidateOptions(): void {
    this.optionsCache = null;
  }

  /** 列出全部手动标记（新标记在前） */
  listMarks(): Promise<CrawlerPathMark[]> {
    return this.prisma.crawlerPathMark.findMany({ orderBy: { createdAt: 'desc' } });
  }

  /** 新增标记：同 path+matchType 去重，重复返回 CONFLICT */
  async addMark(path: string, matchType: string, note?: string | null): Promise<CrawlerPathMark> {
    const cleanPath = normalizeMarkPath(path);
    const type = normalizeMarkMatchType(matchType);
    const dup = await this.prisma.crawlerPathMark.findFirst({ where: { path: cleanPath, matchType: type } });
    if (dup) throw new ConflictException({ status: 409, msg: '该路径已按相同方式标记', data: null });
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : null;
    return this.prisma.crawlerPathMark.create({
      data: { path: cleanPath, matchType: type, note: cleanNote || null },
    });
  }

  /** 删除标记（幂等） */
  async removeMark(id: string): Promise<boolean> {
    const result = await this.prisma.crawlerPathMark.deleteMany({ where: { id: String(id ?? '') } });
    return result.count > 0;
  }

  /** 给单条流量打手动标记（审计由 resolver 负责） */
  async markTraffic(id: string): Promise<boolean> {
    const result = await this.prisma.trafficLog.updateMany({
      where: { id: String(id ?? '') },
      data: { crawlerManualFlag: true },
    });
    return result.count > 0;
  }

  /**
   * 实时评分：每次查标记库（不缓存），保证"标记后历史立即重判"。
   * 标记库为空时仍会走一次轻量查询，量级可控（标记数个位/十位）。
   * ctx 由调用方按页预取（TrafficResolver），避免逐行查库。
   *
   * v0.11.7 修复「分数不按设置来」：此前这里直接用 DEFAULT_CRAWLER_OPTIONS，
   * 设置页改了权重/阈值/状态码分值，列表与详情里的实时评分完全不变。
   */
  async evaluate(
    row: {
      path: string;
      reqHeaders: string | Record<string, unknown> | null;
      reqBody?: string | null;
      respStatus?: number | null;
      respBody?: string | null;
      clientIp?: string | null;
      rowGeo?: string | null;
      ipIsp?: string | null;
      ipOrg?: string | null;
      ipAsn?: string | null;
    },
    ctx: CrawlerContext = {},
  ): Promise<CrawlerEvaluation> {
    const options = await this.options();
    if (!options.enabled) return disabledCrawlerEvaluation();
    const marks = await this.listMarks();
    return evaluateCrawler(
      {
        path: row.path,
        reqHeaders: row.reqHeaders,
        reqBody: row.reqBody,
        respStatus: row.respStatus,
        respBody: row.respBody,
        clientIp: row.clientIp,
        rowGeo: row.rowGeo,
        ipIsp: row.ipIsp,
        ipOrg: row.ipOrg,
        ipAsn: row.ipAsn,
      },
      ctx,
      marks.map((m) => ({ path: m.path, matchType: m.matchType })),
      options,
    );
  }
}
