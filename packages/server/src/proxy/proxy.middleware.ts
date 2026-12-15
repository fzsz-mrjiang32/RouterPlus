import type { NextFunction, Request, Response } from 'express';
import { createReadStream } from 'node:fs';
import { Logger, type INestApplication } from '@nestjs/common';
import type { Rule, Site } from '@prisma/client';
import { AppConfigService } from '../config/app-config.service';
import { ProtocolService } from '../protocol/protocol.service';
import { RulesService } from '../rules/rules.service';
import { TrafficService } from '../traffic/traffic.service';
import { SessionsService } from '../traffic/sessions.service';
import { BannedService } from '../traffic/banned.service';
import { IdentityService } from '../traffic/identity.service';
import { buildUpstreamUrl } from '../common/ssrf';
import { normalizePath, sleep } from '../common/path';
import { fromJsonText, parseStringMap } from '../common/json-field';
import { applyJsonPatch } from '../common/json-patch';
import { pickClientIp } from '../common/client-ip';
import { hasControlChar } from '../common/text-guard';
import { lookupGeo } from '../common/ip-geo';
import { detectEgressIp } from '../common/egress-ip';
import { applyHeaderRewrite } from '../common/rewrite/header-rewrite';
import { runRewriteSteps } from '../common/rewrite/steps';
import { conditionStage, evalCondition, parseCondition, type CondSubject } from '../common/rewrite/conditions';
import { resolveTemplate } from '../common/rewrite/variables';
import {
  capabilitiesOf,
  canRewriteBody,
  isJsonContentType,
  isRequestStep,
  isResponseStep,
} from '../common/rewrite/phases';
import type { ReqHeaderConfig, ResHeaderConfig, RewriteContext, RewriteStep, RewriteWorkspace } from '../common/rewrite/types';
import * as liveCredentials from '../common/live-credentials';
import { MASK } from '../common/redact';
import { AssetService } from '../rules/asset.service';
import { PageService } from '../rules/page.service';
import { WorkerService } from '../traffic/worker.service';
import { extOf, inferContentType } from '../rules/content-type';
import { buildRuleTrace, type RuleTraceEntry } from '../rules/rule-trace';
import { RuleStatsService } from '../rules/rule-stats.service';
import { DeviceIdentityService } from '../traffic/device-identity.service';
import { extractDeviceIds } from '../traffic/device-identity';
import { sanitizeIdentityValue } from '../common/identity-sanitize';
import { extractDeviceIdHints, isShortDeviceId, pickShortDeviceId } from '../gateway/device-id-hints';
import { earlyIdentityFields, IdentityMergeService, type DeviceIdentityResolution } from '../traffic/identity-merge.service';
import { readInboundTlsMs } from '../gateway/inbound-tls';
import { requestUpstreamStream } from './upstream-client';
import { detectExploitProbe } from './exploit-guard';
import {
  ResponseCache,
  buildCacheKey,
  forbidsCache,
  hasCredentials,
  isCacheable,
  isCacheableBody,
} from './response-cache';
// v2.0.0-a14：CDN 策略化缓存（可选依赖，测试夹具未注册时回退原站点级缓存）
import { CdnService } from './cdn.service';
import { SiteService, siteUpstreamBase, upstreamPathFor } from '../gateway/site.service';
import { IdentityRunnerService } from '../gateway/identity-runner.service';
import { IdentityModuleService } from '../gateway/identity-module.service';
import { BannedIpService } from '../traffic/banned-ip.service';
import { WafAccessService } from '../traffic/waf-access.service';
import { UnderAttackService } from '../traffic/under-attack.service';
import { UserGroupService } from '../traffic/user-group.service';
import type { Readable } from 'node:stream';
// v2.0.0：预览版 engine 数据面切流（可选依赖，测试夹具未注册时降级）
import { EngineService } from '../engine/engine.service';
import { forwardToEngine } from '../engine/engine-forward';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);
/** 控制台自己的路径前缀（不含 consolePath，后者运行时注入） */
export const RESERVED_PREFIXES = [
  '/graphql',
  '/auth',
  '/raw',
  '/tools',
  '/health',
  '/ota',
  '/replay',
  '/rule-asset',
];
const SKIP_REQUEST_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding']);
const SKIP_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

/**
 * v2.0.0-a3：源站侧响应头归一化（IncomingHttpHeaders → Record<string,string>）。
 * 保留上游真实返回的全部头（含 set-cookie），仅做值的安全过滤；不做 SKIP_RESPONSE_HEADERS
 * 过滤——源站侧要展示「真实响应」，content-encoding/length 也属于真实数据。
 */
function normalizeOrigHeaders(input: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    if (v === undefined) continue;
    const text = Array.isArray(v) ? v.join(', ') : String(v);
    if (!isSafeHeaderValue(text)) continue;
    out[k.toLowerCase()] = text;
  }
  return out;
}
const UPSTREAM_TIMEOUT_MS = 15_000;
/** 流式传输的空闲超时：长时间没有新数据才断，大文件慢速下载不被总时长卡死 */
const STREAM_IDLE_TIMEOUT_MS = 60_000;
/** 缓冲通路的上游响应体上限（与 upstream-client 的默认值同源，可被环境变量覆盖） */
const PROXY_RES_LIMIT = (() => {
  const n = Number(process.env.PROXY_MAX_RES_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 64 * 1024 * 1024;
})();
/** redirect 动作只接受这四个状态码，其余一律落 302 */
const REDIRECT_STATUSES = [301, 302, 307, 308];
/** redirect 目标长度上限，防止塞超长 URL 进响应头 */
const MAX_REDIRECT_TARGET_LEN = 2048;
/** TrafficLog.hitRuleIds 上限：只存"匹配且条件通过"的规则 id（FIFO，F10.19） */
const MAX_HIT_RULE_IDS = 20;

/**
 * 计算规则透传（passthroughMode='url'）的目标 URL（F10.17）。
 * - prefix  ：passthroughUrl + 原请求 path+query
 * - custom  ：passthroughUrl + passthroughPathPrefix + 原路径
 * - fixed   ：passthroughUrl + passthroughPathPrefix + query
 * 非法 URL / 计算异常返回 null（调用方降级 inherit 行为并 warn，不 throw 不 5xx）。
 */
export function computePassthroughTarget(
  rule: { passthroughUrl?: string | null; passthroughPathMode?: string | null; passthroughPathPrefix?: string | null },
  pathOnly: string,
  queryString: string,
): URL | null {
  try {
    const base = String(rule.passthroughUrl ?? '').trim();
    if (!base) return null;
    // 相对路径解析需以 / 结尾的基路径，否则最后一段会被替换（/v2 + user → /user）
    const baseUrl = base.endsWith('/') ? base : `${base}/`;
    const base_url = new URL(baseUrl);
    if (base_url.protocol !== 'http:' && base_url.protocol !== 'https:') return null;
    const mode = String(rule.passthroughPathMode ?? 'prefix');
    const prefix = String(rule.passthroughPathPrefix ?? '').replace(/^\/+/, '');
    let rel: string;
    if (mode === 'fixed') {
      rel = prefix + (queryString ? `?${queryString}` : '');
    } else if (mode === 'custom') {
      const original = pathOnly.replace(/^\/+/, '');
      rel = prefix + original + (queryString ? `?${queryString}` : '');
    } else {
      // prefix：带原请求路径与查询串
      rel = pathOnly.replace(/^\/+/, '') + (queryString ? `?${queryString}` : '');
    }
    return new URL(rel, base_url);
  } catch {
    return null;
  }
}

/**
 * 校验 redirect 目标，非法返回 null（调用方降级 502）。
 *
 * 只允许两类目标：
 * - 以 / 开头的站内相对路径（但拒绝 //host 协议相对写法）
 * - http / https 绝对 URL
 * 明确拒绝：控制字符、javascript: 等伪协议、protocol-relative、反斜杠变体。
 */
export function sanitizeRedirectTarget(raw: string): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.length > MAX_REDIRECT_TARGET_LEN) return null;
  // CR/LF 会造成响应头注入，NUL 与制表符一律不认
  if (hasControlChar(text)) return null;
  if (text.includes('\\')) return null;
  if (/^javascript:/i.test(text) || /^data:/i.test(text) || /^vbscript:/i.test(text)) return null;
  if (text.startsWith('//')) return null;
  if (text.startsWith('/')) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.toString();
}

/**
 * mockBody 的 Content-Type 嗅探（F10.25 修复）：
 * 识别链 = HTML/XML 前缀正则 → JSON.parse 严格校验 → text/plain 兜底。
 * 解析成功（对象/数组/标量字面量）才标 application/json；
 * robots.txt / 截断 JSON / 空串等一律回退 text/plain（取代旧"无条件 JSON"兜底）。
 * body > 1MB 跳过解析直接 plain（防热路径超大 mockBody 的解析开销）。
 */
const SNIFF_JSON_MAX_BYTES = 1024 * 1024;

export function sniffMockContentType(body: string): { wire: string; base: string } {
  const head = body.slice(0, 512).trimStart().toLowerCase();
  if (/^<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>]|div[\s>]|script[\s>]|style[\s>]|svg[\s>]|table[\s>])/.test(head)) {
    return { wire: 'text/html; charset=utf-8', base: 'text/html' };
  }
  if (/^(<\?xml|<xml[\s>])/.test(head)) {
    return { wire: 'application/xml; charset=utf-8', base: 'application/xml' };
  }
  // JSON 严格校验：解析成功才是 JSON；失败（含截断 JSON / robots.txt / 空串）一律 plain
  if (Buffer.byteLength(body, 'utf8') <= SNIFF_JSON_MAX_BYTES) {
    try {
      JSON.parse(body);
      return { wire: 'application/json; charset=utf-8', base: 'application/json' };
    } catch {
      /* 非 JSON：走 text/plain 兜底 */
    }
  }
  return { wire: 'text/plain; charset=utf-8', base: 'text/plain' };
}

interface SessionEnvelope {
  status?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

/**
 * 根据错误判定上游错误类别。
 * node 原生错误一定带 code，比字符串匹配可靠得多，所以优先看 code。
 */
function classifyError(e: unknown): { type: string; message: string } {
  const msg = e instanceof Error ? e.message : String(e);
  const code = (e as NodeJS.ErrnoException)?.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || msg.includes('ENOTFOUND') || msg.includes('getaddrinfo'))
    return { type: 'dns_failed', message: msg };
  if (code === 'ECONNREFUSED') return { type: 'conn_refused', message: msg };
  if (code === 'EUPSTREAM_TOO_LARGE') return { type: 'upstream_body_too_large', message: msg };
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'ABORT_ERR' || msg.toLowerCase().includes('timeout'))
    return { type: 'timeout', message: msg };
  if (
    code.startsWith('ERR_TLS') ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'EPROTO' ||
    msg.includes('certificate')
  )
    return { type: 'tls_error', message: msg };
  if (msg.includes('blocked_by_scope') || msg.includes('SSRF')) return { type: 'ssrf_blocked', message: msg };
  return { type: 'upstream_error', message: msg };
}

function classifyKind(pathOnly: string, authPatterns: RegExp[]): 'log' | 'auth' | 'api' {
  if (/^boeyuLog(\/|$)/i.test(pathOnly)) return 'log';
  if (authPatterns.some((re) => re.test(pathOnly))) return 'auth';
  return 'api';
}

/** 登录类路径特征（v0.11.8：提到模块级，避免每个请求 new 三个正则） */
const AUTH_PATH_PATTERNS: readonly RegExp[] = [/Login/i, /login/, /qrCode/];

/** 流式透传时逐块累积的预览上限（只用于流量详情展示，不参与转发） */
const STREAM_PREVIEW_BYTES = 64 * 1024;

/** 响应体可能被规则触碰 → 必须缓冲（不能流式） */
function hasBodyAffectingRule(rules: Rule[]): boolean {
  for (const rule of rules) {
    if (rule.action !== 'rewrite') continue;
    const caps = capabilitiesOf(rule.rewriteMode);
    if (!caps.steps && !caps.legacyFields) continue;
    // legacyFields（jsonPatch / rewritePatch）与步骤里的 jsonPath / script 都要读 body
    if (caps.legacyFields) return true;
    const steps = parseRewriteSteps(rule.rewriteSteps);
    if (steps.some((s) => s.op === 'jsonPath' || s.op === 'script')) return true;
  }
  return false;
}

/** 条件是否引用了响应体（引用就必须缓冲） */
/**
 * 回源 Page 的静态文件到响应：小文件整体读（快），>=1MB 走流式（不占内存）。
 * 返回 true 表示已处理并结束响应。
 */
function servePageFile(
  res: Response,
  pageService: PageService,
  page: Parameters<PageService['resolveFileMeta']>[0],
  relativePath: string,
  logger: Logger,
): boolean {
  const meta = pageService.resolveFileMeta(page, relativePath);
  if (!meta) return false;
  const STREAM_THRESHOLD = 1024 * 1024; // 1MB
  res.statusCode = 200;
  res.setHeader('content-type', meta.contentType);
  if (meta.size >= STREAM_THRESHOLD) {
    // 大文件流式回源
    res.setHeader('content-length', String(meta.size));
    const stream = createReadStream(meta.filePath);
    stream.on('error', (e) => {
      logger.warn(`Page 流式回源失败: ${String(e)}`);
      if (!res.headersSent) { res.statusCode = 500; res.end('page read error'); }
      else res.end();
    });
    stream.pipe(res);
  } else {
    const file = pageService.resolveFile(page, relativePath);
    if (!file) return false;
    res.setHeader('content-length', String(file.body.length));
    res.end(file.body);
  }
  return true;
}

function conditionReadsBody(rules: Rule[]): boolean {
  for (const rule of rules) {
    const node = parseCondition(rule.condition);
    if (node && JSON.stringify(node).includes('"body"')) return true;
  }
  return false;
}

/**
 * 反向代理处理函数。
 *
 * 与旧版的区别：上游不再来自全局 AppConfig，而是按 (监听端口, Host) 解析站点；
 * 规则按站点作用域过滤；身份解析交给站点挂载的身份模块。
 * 未匹配到站点时，按 defaultProxy 决定走默认上游还是直接 404。
 */
export function createProxyMiddleware(app: INestApplication) {
  const logger = new Logger('Proxy');

  /**
   * 依赖在装配期解析一次（v0.11.8）。
   *
   * 旧实现在 handler 体内 `app.get(...)` 共 17 处，等于每个请求走 17 遍 Nest 容器查找；
   * 且用 try/catch 探测「服务是否存在」，把测试夹具的裁剪需求泄漏到了生产热路径。
   * 现在核心服务直接取（缺失即启动失败，早暴露），只有真正可选的两个走 resolveOptional。
   */
  const rulesService = app.get(RulesService);
  const trafficService = app.get(TrafficService);
  const configService = app.get(AppConfigService);
  const protocol = app.get(ProtocolService);
  const sessions = app.get(SessionsService);
  const identity = app.get(IdentityService);
  const bannedService = app.get(BannedService);
  const siteService = app.get(SiteService);
  const identityRunner = app.get(IdentityRunnerService);
  const ruleStats = app.get(RuleStatsService);
  const deviceIdentityService = app.get(DeviceIdentityService);
  const identityModules = app.get(IdentityModuleService);
  const assets = app.get(AssetService);
  const userGroups = app.get(UserGroupService);

  /** 可选依赖：测试夹具可能不提供；缺失时按「功能关闭」降级，绝不断流 */
  const resolveOptional = <T>(token: new (...args: never[]) => T): T | null => {
    try {
      return app.get(token);
    } catch {
      return null;
    }
  };
  const identityMerge = resolveOptional(IdentityMergeService);
  const wafAccess = resolveOptional(WafAccessService);
  const bannedIps = resolveOptional(BannedIpService);
  // v2.0.0：预览引擎切流依赖（缺失时按功能关闭，绝不断流）
  const engineService = resolveOptional(EngineService);
  // RP++：Pages / Workers（可选，测试夹具未注册时按功能关闭降级）
  const pageService = resolveOptional(PageService);
  const workerService = resolveOptional(WorkerService);
  // v2.0.0-a14：CDN（可选，未注册时回退原站点级缓存实例）
  const cdn = resolveOptional(CdnService);
  // Under Attack 应急限流（可选，未注册时降级为不启用）
  const underAttack = resolveOptional(UnderAttackService);
  /** 响应缓存实例：CDN 启用时用其持有的实例（统计/清除作用于同一份），否则用独立 LRU */
  const responseCache = cdn ? cdn.cache : new ResponseCache();

  /** 流式落库上下文（只带流式通路需要的字段，避免把整个 handler 的局部变量搬进来） */
  interface StreamRecordCtx {
    method: string;
    pathOnly: string;
    queryString: string;
    incomingHeaders: Record<string, unknown>;
    reqBodyBuf: Buffer;
    reqContentType: string | null;
    clientIp: string | null;
    deviceIds: string[];
    hitRuleIds: string[];
    timingInboundTlsMs: number | null;
    wafHit: string | null;
    kind: string;
    resolvedSite: Site | null;
    known: {
      userName: string | null;
      accountKey: string | null;
      deviceKey: string | null;
    } | null;
    accountKeyOut: string | null;
    deviceKeyOut: string | null;
    tokenHash: string | null;
    matchedRuleId: string | null;
    matchedRules: RuleTraceEntry[];
    targetHref: string;
    timingRuleMs: number;
    /** v2.0.0-a3：源站侧真实请求（代理→源站）；与客户端侧 reqHeaders/reqBody 分开记录 */
    origReqHeaders?: Record<string, string>;
    origReqBody?: Buffer | null;
  }

  /**
   * 流式回写（v0.11.8）。
   *
   * 与缓冲通路的区别：
   * - 不读 body、不改写、不解析，收到多少字节立刻写给客户端（SSE 的每一帧都能即时到达）；
   * - content-length / content-encoding 原样透传，不重算（gzip 体直接搬，客户端自己解）；
   * - 只保留前 64KB 作为流量详情预览，落库的 respSize 是真实总字节数；
   * - 客户端中途断开时销毁上游流，落库标记 client_aborted。
   */
  const streamToClient = async (
    up: Awaited<ReturnType<typeof requestUpstreamStream>>,
    res: Response,
    started: number,
    t2: number,
    ctx: StreamRecordCtx,
  ): Promise<void> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      const key = k.toLowerCase();
      if (SKIP_RESPONSE_HEADERS.has(key) || key === 'set-cookie') continue;
      if (v === undefined) continue;
      const text = Array.isArray(v) ? v.join(', ') : String(v);
      if (!isSafeHeaderValue(text)) continue;
      headers[key] = text;
    }

    res.statusCode = up.status;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    const setCookies = up.headers['set-cookie'];
    if (setCookies) res.setHeader('set-cookie', Array.isArray(setCookies) ? setCookies : [setCookies]);
    // 便于排查「这条为什么没有详情」：流式记录不落完整 body
    res.setHeader('x-proxy-mode', 'stream');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    // 手动管道而不是 stream.pipeline：预览与转发必须共用**同一个** data 监听器。
    // 若先挂一个预览监听器（会把流切到 flowing 模式、同步吐出已缓冲的首块），
    // 再交给 pipeline 挂第二个监听器，首块就被预览独吞了 —— 表现为
    // 「SSE 首帧延迟到第二帧」「大文件正好少一个 chunk」。
    const preview: Buffer[] = [];
    let previewLen = 0;
    let total = 0;
    let streamError: unknown = null;
    await new Promise<void>((resolve) => {
      const onData = (chunk: Buffer): void => {
        total += chunk.length;
        if (previewLen < STREAM_PREVIEW_BYTES) {
          const take = chunk.subarray(0, STREAM_PREVIEW_BYTES - previewLen);
          preview.push(Buffer.from(take));
          previewLen += take.length;
        }
        // 背压：客户端读得慢就暂停上游，避免在代理进程里无限堆积
        if (!res.write(chunk)) {
          up.stream.pause();
          res.once('drain', () => up.stream.resume());
        }
      };
      up.stream.on('data', onData);
      up.stream.once('end', () => {
        res.end();
        resolve();
      });
      up.stream.once('error', (err) => {
        streamError = err;
        try {
          res.destroy(err as Error);
        } catch {
          /* 已断开 */
        }
        resolve();
      });
      // 客户端断开：别再继续读上游
      res.once('close', () => {
        if (!res.writableEnded) up.stream.destroy();
      });
    });

    const timing = await up.timing;
    const clientGone = !res.writableEnded;
    const errType = streamError ? (clientGone ? 'client_aborted' : classifyError(streamError).type) : null;
    const respContentType = typeof up.headers['content-type'] === 'string' ? up.headers['content-type'] : null;

    // 流量落库绝不能卡在响应完成路径上：SQLite 写入（哪怕 WAL）仍需一次 fsync，
    // 32 并发下串行排队会直接把吞吐从数百 rps 压到 ~110 rps。
    // 这里的结果无人使用（且已有 catch），改为 fire-and-forget；日志最多晚几百毫秒可见。
    void trafficService
      .record({
        method: ctx.method,
        path: ctx.pathOnly,
        query: ctx.queryString || null,
        reqHeaders: ctx.incomingHeaders,
        reqBody: ctx.reqBodyBuf,
        reqContentType: ctx.reqContentType,
        status: up.status,
        respHeaders: { ...headers, 'x-proxy-mode': 'stream' },
        respBody: Buffer.concat(preview),
        respContentType,
        // v2.0.0-a3：源站侧真实交互，独立于客户端侧字段。
        // 源站请求 = 实际发给上游的 fwdHeaders/body（可能已被规则改写）；
        // 源站响应 = 上游原始响应头 up.headers + 原始响应体 preview。
        origReqHeaders: ctx.origReqHeaders,
        origReqBody: ctx.origReqBody ?? null,
        origRespHeaders: normalizeOrigHeaders(up.headers),
        origRespBody: Buffer.concat(preview),
        durationMs: Date.now() - started,
        matchedRuleId: ctx.matchedRuleId,
        matchedRules: ctx.matchedRules,
        upstreamUrl: ctx.targetHref,
        timingRuleMs: ctx.timingRuleMs,
        timingUpstreamMs: timing.totalMs,
        timingBodyMs: timing.downloadMs,
        reqSize: ctx.reqBodyBuf?.length ?? 0,
        respSize: total,
        errorType: errType,
        errorMessage: streamError instanceof Error ? streamError.message : null,
        clientIp: ctx.clientIp,
        upstreamIp: up.remoteIp,
        upstreamPort: up.remotePort,
        httpVersion: up.httpVersion,
        tlsVersion: up.tlsVersion,
        timingDnsMs: timing.dnsMs,
        timingTcpMs: timing.tcpMs,
        timingTlsMs: timing.tlsMs,
        timingTtfbMs: timing.ttfbMs,
        timingDownloadMs: timing.downloadMs,
        connectionReused: up.reused,
        userName: ctx.known?.userName ?? null,
        accountKey: ctx.accountKeyOut,
        deviceKey: ctx.deviceKeyOut,
        tokenHash: ctx.tokenHash,
        deviceIds: ctx.deviceIds,
        hitRuleIds: ctx.hitRuleIds,
        timingInboundTlsMs: ctx.timingInboundTlsMs,
        wafHit: ctx.wafHit,
        kind: ctx.kind,
        siteId: ctx.resolvedSite?.id ?? null,
        siteName: ctx.resolvedSite?.name ?? null,
        note: 'stream',
      })
      .catch((e) => logger.warn(`流式记录失败: ${String(e)}`));

    logger.debug(`${ctx.method} ${ctx.pathOnly} -> ${up.status} (stream, ${total}B, reused=${up.reused})`);
  };

  return async function proxy(req: Request, res: Response, next: NextFunction): Promise<void> {
    void next;
    const method = (req.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.statusCode = 405;
      res.end();
      return;
    }

    const started = Date.now();
    const rawUrl = req.url ?? '/';
    const qIndex = rawUrl.indexOf('?');
    const urlPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
    const queryString = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
    const queryOnly = urlPath;
    const pathOnly = normalizePath(urlPath);
    const queryParams = parseQuery(queryString);
    // 代理 handler 不经过 express，请求体要自己读（超限 413，不无限缓冲）
    let reqBodyBuf: Buffer;
    try {
      reqBodyBuf = await readBody(req, PROXY_REQ_LIMIT);
    } catch (e) {
      if (e instanceof BodyTooLargeError) {
        discardRequest(req);
        res.statusCode = 413;
        try {
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.setHeader('content-length', '18');
          res.end('payload too large');
        } catch {
          req.socket?.destroy();
        }
        return;
      }
      throw e;
    }

    // ---------- v2.0.0 预览引擎切流 ----------
    // 开关开启且 engine 控制面健康时，把请求交给 Rust engine 数据面处理；
    // 任何失败（二进制缺失/未就绪/转发超时）都静默降级回下面的 NestJS 内核逻辑。
    // 功能边界：engine 仅支持 pass/mock/deny/drop，站点路由/WAF/鉴权/重写暂不生效（已向用户标注）。
    if (engineService) {
      try {
        if (await engineService.shouldHandle()) {
          const result = await forwardToEngine(req, res, engineService.dataTarget(), reqBodyBuf);
          if (result.handled) {
            // v2.0.0-a5：engine 路径此前 handled=true 直接 return，完全绕过下方所有落库逻辑，
            // 表现为「切 engine 后流量全部不入库」。这里补记一条 TrafficLog（fire-and-forget，
            // 不阻塞响应）：客户端侧请求/响应完整落库，note 标记来源，便于流量页筛选。
            void trafficService
              .record({
                method,
                path: pathOnly,
                query: queryString || null,
                reqHeaders: req.headers as Record<string, unknown>,
                reqBody: reqBodyBuf.length ? reqBodyBuf : null,
                reqContentType: (req.headers['content-type'] as string) ?? null,
                status: result.status ?? 200,
                respHeaders: result.respHeaders ?? {},
                respBody: result.respBody ?? Buffer.alloc(0),
                respContentType: (result.respHeaders?.['content-type'] as string) ?? null,
                durationMs: Date.now() - started,
                matchedRuleId: null,
                upstreamUrl: engineService.dataTarget(),
                clientIp: pickClientIp(req),
                kind: 'api',
                note: 'engine',
              })
              .catch((e) => logger.warn(`engine 流量落库失败: ${String(e instanceof Error ? e.message : e)}`));
            return;
          }
          if (result.error) logger.warn(`engine 切流降级: ${result.error}`);
        }
      } catch (e) {
        logger.warn(`engine 切流判定失败，降级内核: ${String(e instanceof Error ? e.message : e)}`);
      }
    }

    const incomingHeaders = req.headers as Record<string, unknown>;
    const reqContentType = (req.headers['content-type'] as string | undefined) ?? null;
    const reqBodyText = reqBodyBuf.length > 0 ? reqBodyBuf.toString('utf8') : null;

    // ---------- deviceId 提取（F10.5） ----------
    // 放在 IP 封禁判定之前：被封请求同样要记 deviceIds，流量页才查得到。
    // 纯函数内部 try/catch 不 throw，提取失败返回空数组，转发不受影响。
    const deviceIds = extractDeviceIds({ query: queryParams, reqBodyText, reqContentType });
    // v0.11.8：早退路径（IP 封禁 / WAF 拦截 / 设备封禁 / drop 规则）此前在落库后
    // 才 fire-and-forget 反查，入库时仍是裸设备号（流量页标「待识别」），只能靠人工
    // 到详情页点「重试反查」。现在改为入库前同步反查真人身份：
    // - resolve() 走 IdentityMergeService 按设备 id 缓存（成功 14 天）+ inFlight 去重，
    //   同一设备不会重复打外部反查接口；
    // - 反查到的 accountKey/userName 直接写进本条落库记录，落库即是真人，减少人工干预；
    // - 反查成功时顺带归集历史老记录（fire-and-forget，不阻塞）；失败仍按 did 落库，
    //   只记日志，绝不影响拦截/转发（响应此时已结束或连接已断，await 不阻塞客户端）。
    const resolveEarlyIdentity = async (ids: readonly string[]): Promise<DeviceIdentityResolution | null> => {
      const did = pickShortDeviceId(ids ?? []);
      if (!did || !identityMerge) return null;
      try {
        const res = await identityMerge.resolve(did);
        if (res.ok && res.accountKey) {
          void identityMerge.mergeHistory(did, res).catch((e) =>
            logger.warn(`早退路径历史归集失败(${did}): ${String(e)}`),
          );
          return res;
        }
      } catch (e) {
        logger.warn(`早退路径设备号反查失败(${did}): ${String(e)}`);
      }
      return null;
    };
    // 客户端入站 TLS 握手合计（代理视角；明文入站/取值失败为 null，不伪造）
    const timingInboundTlsMs = readInboundTlsMs(req);

    const clientIp = pickClientIp(req);
    // 归属查询不阻塞转发：响应发出后再 await（私网立即返回，公网失败静默）
    const geoPromise = clientIp ? lookupGeo(clientIp) : Promise.resolve(null);
    const localPort = (req.socket as { localPort?: number } | undefined)?.localPort ?? 0;
    // v0.9.5 链路卡：本机监听 IP + 实际出口 IP（探测进程级缓存，不阻塞转发主链路）
    const listenIp = (req.socket as { localAddress?: string } | undefined)?.localAddress ?? null;
    const egressIpPromise = detectEgressIp().catch(() => null);

    // ---------- WAF 访问控制（F10.22，早于 IP 封禁） ----------
    // 执行顺序铁律（G.13）：①管理员保护 → ②白名单 → ③黑名单 → ④IP 封禁(既有) → …
    // 白名单命中必须豁免后续一切拦截（含 IP 封禁），所以放在最前。
    // geo 等待上限：race 800ms，超时按属地未知处理（geo 类规则不命中，fail-open 不误伤）。
    let wafHit: string | null = null;
    try {
      if (!wafAccess) throw new Error('WafAccessService 未装配');
      if (await wafAccess.isProtectedIp(clientIp)) {
        // ① 管理员豁免：任何黑名单/地域规则配置错误都拦不到控制台；同样记 wafHit 便于排查
        wafHit = JSON.stringify({ list: 'whitelist', kind: 'admin', ruleId: '', method: 'drop', action: 'allow' });
      } else {
        // v0.11.8.1：没有地域规则时仍完全不等 geo（保留关键路径优化）。
        // 但配了地域规则后必须等 geo 真正查完再判定：旧实现 race 800ms，缓存未命中的新 IP
        // 属地查询（ip-geo.ts 双源串行，上限约 5s）还没回来就被判「属地未知」，
        // 于是「仅允许中国」把本该放行的中国 IP 按 exclusive 误拦（落库时 await geoPromise
        // 又拿到了 China，详情显示中国却被拦 —— 用户看到的「部分地区被拦截」）。
        // 这里把上限提到覆盖远端查询上限，只在确实 hang 住时才兜底放行；无地域规则零等待不变。
        const needGeo = await wafAccess.hasGeoRules();
        const geoForWaf = needGeo
          ? await Promise.race([geoPromise.then((g) => g ?? null).catch(() => null), sleep(6000).then(() => null)])
          : null;
        const verdict = await wafAccess.evaluate(clientIp, geoForWaf);
        if (verdict.action === 'allow') {
          // ② 白名单命中：放行进入既有链路（跳过黑名单与 IP 封禁判定）
          wafHit = JSON.stringify({ ...verdict.hit, action: 'allow' });
        } else if (verdict.action === 'block') {
          // ③ 黑名单命中：按 method 处置（drop 断连落 999 / status403 落 403）
          const hitText = JSON.stringify({ ...verdict.hit, action: 'block' });
          let status = 999;
          if (verdict.hit.method === 'status403') {
            status = 403;
            res.statusCode = 403;
            res.setHeader('content-type', 'text/plain; charset=utf-8');
            res.end('Forbidden: blocked by WAF access control');
          } else {
            // 第6条：silent = 真正不响应（挂起连接），而非直接关闭
            blackhole(req, res);
          }
          const geoText =
            geoForWaf && geoForWaf.country
              ? `${geoForWaf.country}${geoForWaf.region ? ' ' + geoForWaf.region : ''}${geoForWaf.city ? ' ' + geoForWaf.city : ''}`.trim()
              : '';
          // v0.11.8：入库前自动反查设备号真人身份（按 id 缓存），落库即写真人，不再停留「待识别」
          const earlyIdentity = await resolveEarlyIdentity(deviceIds);
          await trafficService
            .record({
              method,
              path: pathOnly,
              query: queryString || null,
              reqHeaders: incomingHeaders,
              reqBody: reqBodyBuf,
              reqContentType,
              status,
              respHeaders: status === 403 ? { 'content-type': 'text/plain; charset=utf-8' } : {},
              respBody: Buffer.alloc(0),
              respContentType: status === 403 ? 'text/plain' : null,
              durationMs: Date.now() - started,
              matchedRuleId: null,
              upstreamUrl: null,
              clientIp,
              clientIpGeo: geoText,
              listenIp,
              listenPort: localPort,
              ...earlyIdentityFields(earlyIdentity, { accountKey: null, userName: null }),
              deviceIds,
              timingInboundTlsMs,
              wafHit: hitText,
              kind: 'api',
              siteId: null,
              siteName: null,
              note: 'waf_access',
            })
            .catch(() => undefined);
          return;
        }
      }
    } catch (e) {
      // 判定异常按放行处理：配置写坏不能断流（与封禁判定同口径）
      logger.warn(`WAF 访问控制判定失败，按放行处理: ${String(e)}`);
    }

    // ---------- Under Attack 应急限流（全局兜底，WAF 白名单豁免） ----------
    // 遭遇 CC 洪泛时开启：每 IP 超配额直接 429，不进规则匹配、不落流量正文，
    // 从源头压低数据面 CPU/内存/磁盘压力。关闭时 isBlocked 首行返回 false，零开销。
    if (underAttack?.isEnabled()) {
      const wafAllowed = !!wafHit && wafHit.includes('"action":"allow"');
      if (!wafAllowed && underAttack.isBlocked(clientIp ?? '')) {
        res.statusCode = 429;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.setHeader('retry-after', '60');
        res.setHeader('x-rpplus-under-attack', '1');
        res.end('429 Too Many Requests: under attack protection');
        return;
      }
    }

    // ---------- IP 封禁（早于站点解析与设备封禁） ----------
    // 封禁是管理员显式操作，不受插件开关控制（否则会出现"封了但不生效"）。
    // 判定异常按放行处理，绝不因封禁表故障中断流量。
    // 封禁访问必须落库（note=ip_banned，带 clientIp + geo），流量页默认隐藏、可筛选。
    try {
      const ban = await bannedIps?.banEntry(clientIp);
      if (ban) {
        let status = 999;
        if (ban.method === 'status403') {
          status = 403;
          res.statusCode = 403;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('Forbidden: your IP has been banned');
        } else {
          // 第6条：silent = 真正不响应（挂起连接），而非直接关闭
          blackhole(req, res);
        }
        const geo = await geoPromise;
        // v0.11.8：入库前自动反查设备号真人身份（按 id 缓存），落库即写真人，不再停留「待识别」
        const earlyIdentity = await resolveEarlyIdentity(deviceIds);
        await trafficService
          .record({
            method,
            path: pathOnly,
            query: queryString || null,
            reqHeaders: incomingHeaders,
            reqBody: reqBodyBuf,
            reqContentType,
            status,
            respHeaders: status === 403 ? { 'content-type': 'text/plain; charset=utf-8' } : {},
            respBody: Buffer.alloc(0),
            respContentType: status === 403 ? 'text/plain' : null,
            durationMs: Date.now() - started,
            matchedRuleId: null,
            upstreamUrl: null,
            clientIp,
            clientIpGeo: geo ? `${geo.country}${geo.region ? ' ' + geo.region : ''}${geo.city ? ' ' + geo.city : ''}`.trim() : '',
            listenIp,
            listenPort: localPort,
            ...earlyIdentityFields(earlyIdentity, { accountKey: null, userName: null }),
            deviceIds,
            timingInboundTlsMs,
            kind: 'api',
            siteId: null,
            siteName: null,
            note: 'ip_banned',
          })
          .catch(() => undefined);
        return;
      }
    } catch (e) {
      logger.warn(`IP 封禁判定失败，按放行处理: ${String(e)}`);
    }

    // ---------- RP++ Workers：命中挂载路径的脚本先执行（mitmproxy 风格 flow） ----------
    // 失败一律降级放行（worker 不是单点故障）。
    // 脚本可通过 flow.kill() 断开、flow.response = new Response(...) 短路回包、
    // 或修改 flow.request.headers 影响后续规则/上游；旧的 __respond 顶层返回仍兼容。
    if (workerService) {
      try {
        const worker = await workerService.matchRoute(String(req.headers.host ?? ''), pathOnly);
        if (worker) {
          const result = await workerService.run(
            { name: worker.name, script: worker.script, timeoutMs: worker.timeoutMs },
            { method, url: rawUrl, path: pathOnly, query: queryParams, headers: incomingHeaders, content: '' },
            {},
            { hooks: ['request'] },
          );
          void workerService.recordRun(worker.id);
          const flow = result.flow;
          if (!result.ok) {
            logger.warn(`Worker ${worker.name} 运行失败: ${result.error}`);
          } else if (flow?.killed) {
            res.statusCode = 403;
            res.setHeader('content-type', 'text/plain; charset=utf-8');
            res.end('blocked by worker');
            return;
          } else if (flow?.response) {
            const resp = flow.response;
            res.statusCode = resp.statusCode;
            const ct = String(resp.headers['content-type'] ?? 'application/json; charset=utf-8');
            res.setHeader('content-type', ct);
            res.end(resp.body);
            return;
          } else if (flow) {
            // 把脚本对 flow.request.headers 的改写写回，供后续规则匹配与上游转发使用
            for (const [k, v] of Object.entries(flow.request.headers)) incomingHeaders[k] = v;
          }
        }
      } catch (e) {
        logger.warn(`Worker 处理失败，按放行处理: ${String(e)}`);
      }
    }

    // ---------- 站点解析 ----------
    let resolvedSite: Site | null = null;
    try {
      // 带上路径：同一域名下 /fzsz 与 /other 可以是两个站点
      const hit = await siteService.resolve(localPort, req.headers.host, pathOnly);
      resolvedSite = hit?.site ?? null;
    } catch (e) {
      logger.warn(`站点解析失败: ${String(e)}`);
    }

    const cfg = await configService.get();

    /* ---------------- RP++ Pages / 默认上游文件夹 / 未匹配站点规则 ----------------
     * 未命中站点时，按以下优先级处理（都在规则引擎之前，作为「兜底路由」）：
     *   1) 启用的 Page 命中 routePrefix → 直接回静态文件；
     *   2) 设置-网络里配置了「默认上游文件夹」→ 当作静态根，按路径回文件；
     *   3) 设置了「未匹配站点规则」(JSON) → 按 action/mockStatus/mockBody 直接回包；
     *   4) 以上都没有 → 沿用旧的 defaultProxy / 404 行为。
     * 任何一步出错都降级到下一步，绝不让兜底逻辑成为单点故障。
     */
    if (!resolvedSite) {
      // (1) Page 路由
      if (pageService) {
        try {
          const match = await pageService.matchRoute(String(req.headers.host ?? ''), pathOnly);
          if (match && servePageFile(res, pageService, match.page, match.relativePath, logger)) return;
        } catch (e) {
          logger.warn(`Page 路由处理失败，继续兜底: ${String(e)}`);
        }
      }
      // (2) 默认上游文件夹（RP++ 取代 env 默认上游）
      const folderName = cfg.defaultUpstreamFolder;
      if (pageService && folderName) {
        try {
          const pseudo = {
            id: 'default',
            name: '__default__',
            folderName,
            routePrefix: '',
            hosts: '',
            indexFile: 'index.html',
            enabled: true,
            note: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          if (servePageFile(res, pageService, pseudo, pathOnly, logger)) return;
        } catch (e) {
          logger.warn(`默认上游文件夹处理失败，继续兜底: ${String(e)}`);
        }
      }
      // (3) 未匹配站点规则（RP++：支持 action + 条件 DSL，兼容旧 mock 字段）
      // 支持 action: mock(默认) / block / redirect / passthrough(不拦截，继续后续逻辑)
      const ruleRaw = cfg.unmatchedSiteRule;
      if (ruleRaw && ruleRaw.trim()) {
        try {
          const rule = JSON.parse(ruleRaw) as Record<string, unknown>;
          // 条件求值（可选）：condition 为 JSON 字符串或对象；不满足则跳过本规则
          const condRaw = typeof rule.condition === 'string'
            ? rule.condition
            : rule.condition ? JSON.stringify(rule.condition) : null;
          const node = parseCondition(condRaw);
          let conditionPass = true;
          if (node) {
            const subject: CondSubject = {
              status: 0,
              method,
              path: pathOnly,
              query: queryParams,
              reqHeaders: toHeaderMap(incomingHeaders as Record<string, unknown>),
              resHeaders: {},
              resBody: '',
              reqBody: '',
              user: null,
              clientIp,
              vars: {},
            };
            conditionPass = evalCondition(node, subject);
            if (!conditionPass) logger.debug(`未匹配站点规则条件未满足，跳过: ${pathOnly}`);
          }
          const action = conditionPass ? (String(rule.action ?? 'mock').toLowerCase() || 'mock') : 'passthrough';
          if (action !== 'passthrough') {
            if (action === 'block') {
              res.statusCode = typeof rule.status === 'number' ? rule.status : 403;
              res.setHeader('content-type', String(rule.contentType ?? 'text/plain; charset=utf-8'));
              res.end(String(rule.body ?? rule.mockBody ?? 'Blocked'));
              return;
            }
            if (action === 'redirect') {
              const location = String(rule.location ?? rule.url ?? '');
              if (location) {
                res.statusCode = typeof rule.status === 'number' ? rule.status : 302;
                res.setHeader('location', location);
                res.end('');
                return;
              }
            }
            // mock（默认，兼容旧 mockStatus/mockBody）
            const status = typeof rule.status === 'number'
              ? rule.status
              : typeof rule.mockStatus === 'number' ? rule.mockStatus : 200;
            const body = String(rule.body ?? rule.mockBody ?? '');
            res.statusCode = status;
            res.setHeader('content-type', String(rule.contentType ?? 'application/json; charset=utf-8'));
            const headers = rule.headers && typeof rule.headers === 'object'
              ? (rule.headers as Record<string, string>) : null;
            if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, String(v));
            res.end(body);
            return;
          }
        } catch (e) {
          logger.warn(`未匹配站点规则解析失败，继续兜底: ${String(e)}`);
        }
      }
      // (4) 旧行为
      if (!cfg.defaultProxy) {
        res.statusCode = 404;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('no site configured for this host');
        return;
      }
    }

    // ---------- 站点级漏洞探测拦截（blockExploits） ----------
    // 只对显式开启的站点生效；控制台自身前缀永远放行（避免拦掉 GraphQL / auth）。
    if (resolvedSite?.blockExploits) {
      try {
        const probe = detectExploitProbe(rawUrl, cfg.consolePath);
        if (probe) {
          const body = Buffer.from('Blocked', 'utf8');
          res.statusCode = 403;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.setHeader('content-length', String(body.length));
          res.end(body);
          logger.warn(`命中漏洞探测特征(${probe})，已拦截 ${method} ${urlPath}`);
          await trafficService
            .record({
              method,
              path: pathOnly,
              query: queryString || null,
              reqHeaders: incomingHeaders,
              reqBody: reqBodyBuf,
              reqContentType,
              status: 403,
              respHeaders: { 'content-type': 'text/plain; charset=utf-8' },
              respBody: body,
              respContentType: 'text/plain',
              durationMs: Date.now() - started,
              matchedRuleId: null,
              upstreamUrl: null,
              reqSize: reqBodyBuf?.length ?? 0,
              respSize: body.length,
              // TrafficLog 没有 note 列：把拦截原因落到 errorType，便于流量页筛出来
              errorType: 'block_exploits',
              clientIp,
              listenIp,
              listenPort: localPort,
              deviceIds,
              timingInboundTlsMs,
              wafHit,
              kind: classifyKind(pathOnly, []),
              siteId: resolvedSite.id,
              siteName: resolvedSite.name,
              note: 'block_exploits',
            })
            .catch((e) => logger.warn(`block_exploits 记录失败: ${String(e)}`));
          return;
        }
      } catch (e) {
        // 判定异常按放行处理：站点策略不能成为单点故障
        logger.warn(`漏洞探测判定失败，按放行处理: ${String(e)}`);
      }
    }

    // 身份模块：站点绑定的模块 > 内置 boeyu 兼容模式
    const effectiveMod = await identityModules.forSite(resolvedSite?.identityModuleId ?? null);

    const ctx = {
      headers: incomingHeaders,
      query: queryParams,
      body: reqBodyBuf.length > 0 ? reqBodyBuf : null,
      rawBodyText: reqBodyText ?? undefined,
      method,
      path: pathOnly,
    };
    const hint = identityRunner.inspect(effectiveMod, ctx);
    const kind = classifyKind(pathOnly, [...AUTH_PATH_PATTERNS]);

    // v0.9.6：16 位 hex 设备号（boeyu_device_id）不是真人账号。
    // 请求侧字段（boeyu_device_id / boeyu_share_device_id / device_id / DEVICE_KEY）
    // 统一归一为设备线索；命中后加入 deviceIds，落库后反查真人并批量归集历史。
    // v0.11.7：deviceIds（宽口径键名匹配）也要参与挑选——此前只认 hints 白名单字段，
    // 设备号明明落进了 deviceIds 却因为 pendingDeviceId 为空而完全不反查。
    const pendingDeviceId = pickShortDeviceId([
      ...extractDeviceIdHints({ headers: incomingHeaders, query: queryParams, body: ctx.body, rawBodyText: ctx.rawBodyText }),
      hint.deviceIdHint,
      hint.deviceKey,
      ...deviceIds,
    ]);
    if (pendingDeviceId && !deviceIds.some((d) => d.toUpperCase() === pendingDeviceId)) {
      deviceIds.push(pendingDeviceId);
    }

    // ---------- 封禁 ----------
    if (hint.deviceKey) {
      const banned = await bannedService.isBanned(hint.deviceKey);
      if (banned) {
        logger.warn(`已封禁设备请求被丢弃: ${hint.deviceKey} ${method} /${pathOnly}`);
        // 第6条：静默丢弃改为真正不响应，不再只是关闭连接
        blackhole(req, res);
        // v0.11.8：入库前自动反查设备号真人身份（按 id 缓存），落库即写真人，不再停留「待识别」
        const earlyIdentity = await resolveEarlyIdentity(deviceIds);
        await trafficService.record({
          method,
          path: pathOnly,
          query: queryString || null,
          reqHeaders: incomingHeaders,
          reqBody: reqBodyBuf,
          reqContentType,
          status: 0,
          respHeaders: {},
          respBody: Buffer.alloc(0),
          respContentType: null,
          durationMs: Date.now() - started,
          matchedRuleId: null,
          upstreamUrl: null,
          clientIp,
          deviceKey: hint.deviceKey,
          deviceIds,
          timingInboundTlsMs,
          wafHit,
          // 反查命中真人时写真人身份；未命中回退原口径（deviceKey 加密串不冒充 accountKey）
          ...earlyIdentityFields(earlyIdentity, {
            accountKey: sanitizeIdentityValue(hint.deviceKey),
            userName: null,
          }),
          tokenHash: null,
          kind,
          siteId: resolvedSite?.id ?? null,
          siteName: resolvedSite?.name ?? null,
          note: 'device_banned',
        });
        return;
      }
    }

    const tokenHash = hint.token ? identity.hashToken(hint.token) : null;

    // 用户 ID：请求里带 uid / userId 时用它做账号线索（用户名留空）。
    // 以前这里 fallback 到 deviceKey，导致页面把 deviceKey 显示成「uid xxx」——两者不是一回事。
    // v0.11.3：必须在 resolve 之前提取——走 uid 的业务请求（日志上报 / 锁屏轮询 / 状态查询）
    // 只带 uid、不带 device_key / token，要靠 accountKey 命中登录时建档的真人身份。
    const userKey = identity.extractUserKey(ctx);
    const known =
      hint.direct ?? identity.resolve({ deviceKey: hint.deviceKey, tokenHash, accountKey: userKey });

    // 只泄露了 uid + deviceKey 的接口：把两者绑起来，后续同设备请求就能认出来
    if (userKey && !known && (hint.deviceKey || hint.token)) {
      identity.remember({
        deviceKey: hint.deviceKey,
        token: hint.token,
        accountKey: userKey,
        userName: null,
      });
    }

    // v0.9.6：设备号绝不冒充 accountKey（包括旧身份映射里残留的 16 位 hex）
    const knownAccountKey = known?.accountKey && !isShortDeviceId(known.accountKey) ? known.accountKey : null;
    const accountKeyOut = knownAccountKey ?? (userKey && !isShortDeviceId(userKey) ? userKey : null);
    const deviceKeyOut = known?.deviceKey ?? hint.deviceKey ?? null;

    // F13：用户名是唯一主键——有用户名按用户名刷新，没有才退回设备号（加密 deviceKey 在服务内被丢弃）
    void sessions.touchByIdentity({
      userName: known?.userName ?? null,
      accountKey: accountKeyOut,
      deviceKey: deviceKeyOut,
      deviceId: pendingDeviceId,
    });

    // v0.11.1：按 Authorization 令牌续会话。
    // 客户端的业务请求（策略/日志/锁屏轮询）只带 token 不带用户名，脱敏关闭后
    // 令牌原文可落库，这里直接把请求归到对应用户；令牌尚未建档时不新建（等登录响应）。
    if (hint.token) {
      void sessions.touchByAuthToken(hint.token, !cfg.maskSensitiveHeaders);
    }

    // ---------- 规则（按站点作用域过滤） ----------
    let matchedRules: Rule[] = [];
    try {
      // 用户组归属来自 Session.userGroupId（短 TTL 缓存）；
      // 求组失败按未识别处理，不阻断规则匹配。
      const userGroupId = await userGroups.groupOfDevice(deviceKeyOut);
      matchedRules = await rulesService.matchAll(method, pathOnly, resolvedSite?.id ?? null, userGroupId);
    } catch (e) {
      logger.warn(`规则匹配失败，按透传处理: ${String(e)}`);
    }
    const t1 = Date.now();

    // ---------- 条件 DSL（请求期） ----------
    // 请求阶段拿不到 status / 响应头 / 响应体，引用这些字段的规则留到响应阶段再判。
    // 判定异常一律 fail-open（按命中处理）：配置写坏不能断流。
    const reqSubject: CondSubject = {
      status: 0,
      method,
      path: pathOnly,
      query: queryParams,
      reqHeaders: toHeaderMap(incomingHeaders as Record<string, unknown>),
      resHeaders: {},
      resBody: '',
      reqBody: reqBodyText ?? '',
      user: known
        ? { accountKey: known.accountKey, userName: known.userName, deviceKey: known.deviceKey }
        : null,
      clientIp,
      vars: {},
    };
    const requestRules = matchedRules.filter((rule) => {
      try {
        const node = parseCondition(rule.condition);
        if (conditionStage(node) !== 'request') return false;
        return evalCondition(node, reqSubject);
      } catch (e) {
        logger.warn(`规则 ${rule.id} 条件判定异常，按命中处理: ${String(e)}`);
        return true;
      }
    });

    // ---------- 规则匹配计数（F10.19） ----------
    // 匹配口径 = 条件评估命中（requestPassedIds）；地址命中但条件未通过的不计。
    // 只挂真实转发链路；dry-run / 规则页预览不计数（避免污染统计）。
    // try/catch 不 throw：统计失败绝不影响转发。
    const requestPassedIds = new Set(requestRules.map((r) => r.id));
    const hitRuleIds: string[] = [...requestPassedIds].slice(0, MAX_HIT_RULE_IDS);
    try {
      for (const id of hitRuleIds) ruleStats.recordMatch(id, new Date());
    } catch (e) {
      logger.warn(`规则匹配计数失败: ${String(e)}`);
    }

    // 动作优先级：drop > redirect > block > mock > rewrite（每种动作各取第一条命中的规则）
    const dropRule = requestRules.find((r) => r.action === 'drop') ?? null;
    const redirectRule = requestRules.find((r) => r.action === 'redirect') ?? null;
    const blockRule = requestRules.find((r) => r.action === 'block') ?? null;
    const mockRule = requestRules.find((r) => r.action === 'mock') ?? null;
    // 决定性 bug 修复（v0.10.0）：rewrite 候选集不能来自 requestRules。
    // requestRules 只含「请求阶段条件已通过」的规则；条件里引用 status/body 的 rewrite
    // 规则在请求期就被剔除，响应期再也捞不回来 → 100% 不执行。
    // 现在候选集只看「地址+方法命中 + action=rewrite」，条件按阶段在各自阶段单独判定。
    const rewriteCandidates = matchedRules.filter((r) => r.action === 'rewrite');
    // 请求期仍需判定「请求阶段条件」：响应条件的规则此刻不跑请求步骤，但保留进候选集。
    const rewriteRules = rewriteCandidates.filter((rule) => {
      try {
        const node = parseCondition(rule.condition);
        if (conditionStage(node) === 'response') return false; // 响应条件：请求期跳过
        return evalCondition(node, reqSubject);
      } catch (e) {
        logger.warn(`rewrite 规则 ${rule.id} 请求期条件判定异常，按命中处理: ${String(e)}`);
        return true;
      }
    });

    // ---------- 命中轨迹 ----------
    // 老实现只落 matchedRuleId，且写的是 matchedRules[0]（地址匹配到的第一条），
    // 与「实际执行了哪条」无关。于是 matchPath='*' 的 WAF 规则只要优先级靠前，
    // 流量面板就恒显示「已匹配」，哪怕它一条条件都没满足。
    // 现在分开记：matchedRuleId=真执行的那条，matchedRules=全部匹配 + 执行状态。
    /** 真正执行了动作的规则 */
    const traceApplied = new Set<string>();
    /** 一旦早退（drop/redirect/block/mock），后面的规则不再执行 */
    let traceShortCircuit: { id: string; action: string } | null = null;

    const traceFor = (): RuleTraceEntry[] =>
      buildRuleTrace({
        matched: matchedRules.map((r) => ({ id: r.id, name: r.name, action: r.action, priority: r.priority })),
        requestPassed: requestPassedIds,
        appliedIds: traceApplied,
        shortCircuitBy: traceShortCircuit,
      });

    /** 实际执行的规则 id（按 priority 顺序取第一条已执行的） */
    const appliedRuleId = (): string | null => matchedRules.find((r) => traceApplied.has(r.id))?.id ?? null;

    /** 登记「这条规则真的执行了」，并把它记为早退点 */
    const markApplied = (rule: { id: string; action: string }, shortCircuit = false): void => {
      traceApplied.add(rule.id);
      if (shortCircuit) traceShortCircuit = { id: rule.id, action: rule.action };
      // 执行计数（F10.19）：applied 才计；被接管/短路的规则计匹配不计执行。
      try {
        ruleStats.recordExec(rule.id, new Date());
      } catch {
        /* 统计失败不影响转发 */
      }
    };

    /**
     * 取最终生效的状态码覆盖值。
     * 从低优先级往高优先级反向扫描，最后一条命中的规则（含条件）胜出；
     * 请求期还拿不到响应字段时，响应期条件一律按命中处理（覆盖值照常生效）。
     */
    const pickOverrideStatus = (subject: CondSubject | null, stage: 'request' | 'response'): number | null => {
      for (let i = matchedRules.length - 1; i >= 0; i -= 1) {
        const rule = matchedRules[i];
        if (rule.overrideStatus == null) continue;
        try {
          const node = parseCondition(rule.condition);
          if (stage === 'request' && conditionStage(node) === 'response') return rule.overrideStatus;
          if (!subject || evalCondition(node, subject)) return rule.overrideStatus;
        } catch {
          return rule.overrideStatus;
        }
      }
      return null;
    };

    /**
     * 早退动作的统一落库字段（与 mock 分支同口径）。
     * 403 拦截 / mock / redirect 的记录同样必须带客户端 IP——
     * 否则被封、被拦的请求在流量页查不到来源，没法追溯是谁在打。
     */
    const earlyRecordBase = async (): Promise<Parameters<TrafficService['record']>[0]> => {
      const geo = await geoPromise.catch(() => null);
      return {
      method,
      path: pathOnly,
      query: queryString || null,
      reqHeaders: incomingHeaders,
      reqBody: reqBodyBuf,
      reqContentType,
      status: 0,
      respHeaders: {},
      respBody: Buffer.alloc(0),
      respContentType: null,
      durationMs: Date.now() - started,
      // 注意：这里取的是「真正执行了」的规则，不是「地址匹配到的第一条」。
      // 调用方会在 traceApplied 里先登记自己，再调本函数。
      matchedRuleId: appliedRuleId(),
      matchedRules: traceFor(),
      upstreamUrl: null,
      timingRuleMs: t1 - started,
      timingUpstreamMs: 0,
      timingBodyMs: 0,
      reqSize: reqBodyBuf?.length ?? 0,
      clientIp,
      clientIpGeo: geo ? `${geo.country}${geo.region ? ' ' + geo.region : ''}${geo.city ? ' ' + geo.city : ''}`.trim() : '',
      userName: known?.userName ?? null,
      accountKey: accountKeyOut,
      deviceKey: deviceKeyOut,
      tokenHash,
      deviceIds,
      hitRuleIds,
      timingInboundTlsMs,
      wafHit,
      kind,
      siteId: resolvedSite?.id ?? null,
      siteName: resolvedSite?.name ?? null,
      };
    };

    /** 读响应文件资产：任何异常都降级为"没有文件"，继续走普通 mock */
    const readAssetSafe = (name: string): Buffer | null => {
      try {
        return assets.read(name);
      } catch (e) {
        logger.warn(`响应文件读取失败 ${name}: ${String(e)}`);
        return null;
      }
    };

    // ---------- drop：不给客户端任何内容 ----------
    // silent = 真正不响应（挂起连接，客户端等到超时）；reset = RST 复位立即感知。
    if (dropRule) {
      let dropped = false;
      try {
        if (dropRule.dropMode === 'reset') {
          // RST 复位：客户端立刻感受到连接被重置，不留 TIME_WAIT
          req.socket?.resetAndDestroy?.() ?? req.socket?.destroy();
        } else {
          // 第6条：静默丢弃改为真正不响应，不再只是关闭连接
          blackhole(req, res);
        }
        dropped = true;
      } catch (e) {
        // 断连失败不能把请求卡死，降级为继续走后续动作/透传
        logger.warn(`drop 断连异常，降级透传: ${String(e)}`);
      }
      if (dropped) {
        markApplied(dropRule, true);
        // v0.11.8：入库前自动反查设备号真人身份（按 id 缓存），落库即写真人，不再停留「待识别」
        const earlyIdentity = await resolveEarlyIdentity(deviceIds);
        const dropBase = await earlyRecordBase();
        await trafficService
          .record({
            ...dropBase,
            // 丢弃连接在 HTTP 层没有状态码，但流量页需要可见：约定用 999 展示
            status: 999,
            matchedRuleId: dropRule.id,
            errorType: 'dropped',
            // 反查命中真人时覆盖 earlyRecordBase 里的裸设备号口径
            ...earlyIdentityFields(earlyIdentity, {
              accountKey: dropBase.accountKey ?? null,
              userName: dropBase.userName ?? null,
            }),
            note: `drop:${dropRule.id}`,
          })
          .catch((e) => logger.warn(`drop 记录失败: ${String(e)}`));
        return;
      }
    }

    // ---------- redirect：302 等跳转，非法目标降级 502 ----------
    if (redirectRule) {
      const redirectCtx: RewriteContext = {
        clientIp,
        method,
        path: pathOnly,
        query: queryParams,
        reqHeaders: reqSubject.reqHeaders,
        resHeaders: {},
        resBody: '',
        user: reqSubject.user,
        vars: {},
      };
      let decision: { status: number; location: string | null; invalid: boolean } | null = null;
      try {
        const target = sanitizeRedirectTarget(resolveTemplate(redirectRule.redirectTo ?? '', redirectCtx));
        const status = REDIRECT_STATUSES.includes(redirectRule.redirectStatus) ? redirectRule.redirectStatus : 302;
        decision = { status: target ? status : 502, location: target, invalid: target === null };
      } catch (e) {
        logger.warn(`redirect 目标解析异常，降级透传: ${String(e)}`);
      }

      if (decision) {
        const headers: Record<string, string> = {};
        let body = Buffer.alloc(0);
        let contentType: string | null = null;
        if (decision.invalid) {
          body = Buffer.from(JSON.stringify({ status: 502, msg: 'redirect_invalid', data: null }), 'utf8');
          contentType = 'application/json; charset=utf-8';
          headers['content-type'] = contentType;
        } else if (decision.location) {
          headers['location'] = decision.location;
        }
        res.statusCode = decision.status;
        for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
        res.setHeader('content-length', String(body.length));
        res.end(body.length > 0 ? body : undefined);

        markApplied(redirectRule, true);
        await trafficService
          .record({
            ...(await earlyRecordBase()),
            status: decision.status,
            respHeaders: headers,
            respBody: body,
            respContentType: contentType,
            matchedRuleId: redirectRule.id,
            errorType: decision.invalid ? 'redirect_invalid' : null,
            note: `redirect:${redirectRule.id}`,
          })
          .catch((e) => logger.warn(`redirect 记录失败: ${String(e)}`));
        return;
      }
    }

    // ---------- block：403 + Blocked ----------
    if (blockRule) {
      try {
        const body = Buffer.from('Blocked', 'utf8');
        res.statusCode = 403;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.setHeader('content-length', String(body.length));
        res.end(body);

        markApplied(blockRule, true);
        await trafficService
          .record({
            ...(await earlyRecordBase()),
            status: 403,
            respHeaders: { 'content-type': 'text/plain; charset=utf-8' },
            respBody: body,
            respContentType: 'text/plain',
            matchedRuleId: blockRule.id,
            note: `block:${blockRule.id}`,
          })
          .catch((e) => logger.warn(`block 记录失败: ${String(e)}`));
        return;
      } catch (e) {
        logger.warn(`block 处理异常，降级透传: ${String(e)}`);
      }
    }

    // ---------- mock ----------
    if (mockRule) {
      if (mockRule.delayMs && mockRule.delayMs > 0) await sleep(mockRule.delayMs);
      const status = mockRule.mockStatus ?? pickOverrideStatus(reqSubject, 'request') ?? 200;

      // 响应文件优先：命中资产就直接回文件（二进制响应不跑改写步骤）
      const fileBuf = mockRule.responseFile ? readAssetSafe(mockRule.responseFile) : null;
      if (fileBuf) {
        const name = mockRule.responseFile as string;
        const contentType = mockRule.smartContentType
          ? inferContentType(extOf(name))
          : (mockRule.responseFileType ?? 'application/octet-stream');
        res.statusCode = status;
        res.setHeader('content-type', contentType);
        res.setHeader('content-length', String(fileBuf.length));
        res.end(fileBuf);

        markApplied(mockRule, true);
        await trafficService
          .record({
            ...(await earlyRecordBase()),
            status,
            respHeaders: { 'content-type': contentType },
            respBody: fileBuf,
            respContentType: contentType,
            matchedRuleId: mockRule.id,
            respSize: fileBuf.length,
            note: `mock-file:${name}`,
          })
          .catch((e) => logger.warn(`mock 记录失败: ${String(e)}`));
        return;
      }

      const body = mockRule.mockBody ?? protocol.successJson();
      // mockBody 是任意文本：HTML / XML 不能硬标 application/json，
      // 否则浏览器会把网页当纯文本显示或触发下载（v0.7.0 修复）
      const mockContentType = sniffMockContentType(body);
      res.statusCode = status;
      res.setHeader('content-type', mockContentType.wire);
      res.setHeader('content-length', String(Buffer.byteLength(body, 'utf8')));
      res.end(body);

      // mock 真正执行了，登记后再落库（否则日志里记的是优先级最高的那条匹配规则）
      markApplied(mockRule, true);
      const mockLog = await trafficService.record({
        method,
        path: pathOnly,
        query: queryString || null,
        reqHeaders: incomingHeaders,
        reqBody: reqBodyBuf,
        reqContentType,
        status,
        respHeaders: { 'content-type': mockContentType.wire },
        respBody: Buffer.from(body, 'utf8'),
        respContentType: mockContentType.base,
        durationMs: Date.now() - started,
        matchedRuleId: mockRule.id,
        matchedRules: traceFor(),
        upstreamUrl: null,
        timingRuleMs: t1 - started,
        timingUpstreamMs: 0,
        timingBodyMs: 0,
        reqSize: reqBodyBuf?.length ?? 0,
        respSize: Buffer.byteLength(body, 'utf8'),
        clientIp,
        deviceIds,
        hitRuleIds,
        timingInboundTlsMs,
        wafHit,
        timingDnsMs: 0,
        timingTcpMs: 0,
        timingTlsMs: 0,
        timingTtfbMs: 0,
        timingDownloadMs: 0,
        userName: known?.userName ?? null,
        accountKey: accountKeyOut,
        deviceKey: deviceKeyOut,
        tokenHash,
        kind,
        siteId: resolvedSite?.id ?? null,
        siteName: resolvedSite?.name ?? null,
        note: 'mock',
      });
      if (mockLog) liveCredentials.put(mockLog.id, { headers: toHeaderMap(incomingHeaders as Record<string, unknown>) });
      return;
    }

    // ---------- 上游地址 ----------
    // 走到这里说明没有任何早退动作生效：改写规则与透传规则从这一刻起真正执行。
    // 先登记再落库，早退分支之外的记录才拿得到正确的 appliedRuleId()。
    for (const r of rewriteRules) traceApplied.add(r.id);
    {
      const passthroughRule = requestRules.find((r) => r.action === 'passthrough');
      if (passthroughRule) traceApplied.add(passthroughRule.id);
    }

    // ---------- RP++：站点上游指向 Page / 文件夹时，本地回静态文件 ----------
    if (resolvedSite && pageService) {
      const kind = (resolvedSite as Record<string, unknown> & { upstreamKind?: string }).upstreamKind;
      const ref = String((resolvedSite as Record<string, unknown> & { upstreamRef?: string }).upstreamRef ?? '');
      if ((kind === 'page' || kind === 'folder') && ref) {
        try {
          let folderName = ref;
          let indexFile = 'index.html';
          if (kind === 'page') {
            const page = await pageService.findById(ref);
            if (!page || !page.enabled) {
              res.statusCode = 404;
              res.end('page disabled or not found');
              return;
            }
            folderName = page.folderName;
            indexFile = page.indexFile;
            // 去掉 page 的 routePrefix 后剩余路径
            const prefix = String(page.routePrefix ?? '').replace(/^\/+|\/+$/g, '');
            const rel = prefix && pathOnly.startsWith(prefix) ? pathOnly.slice(prefix.length).replace(/^\/+/, '') : pathOnly;
            if (servePageFile(res, pageService, { ...page, folderName, indexFile }, rel, logger)) return;
          } else {
            const pseudo = {
              id: 'folder', name: '__folder__', folderName: ref, routePrefix: '', hosts: '', indexFile,
              enabled: true, note: null, createdAt: new Date(), updatedAt: new Date(),
            };
            if (servePageFile(res, pageService, pseudo, pathOnly, logger)) return;
          }
          // 命中 page/folder 但文件不存在：回 404，不走默认上游（避免泄露上游内容）
          res.statusCode = 404;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('file not found');
          return;
        } catch (e) {
          logger.warn(`Page/Folder 上游处理失败，回退默认上游: ${String(e)}`);
        }
      }
    }

    const upstreamBase = resolvedSite ? siteUpstreamBase(resolvedSite) : cfg.upstreamBase;
    let target: URL;
    try {
      // 规则透传 URL 模式（F10.17）：取优先级最高且 passthroughMode='url' 的规则。
      // 计算异常 / 非法 URL 降级 inherit 行为（warn，不 throw 不 5xx）。
      let passthroughTarget: URL | null = null;
      const ptRule = requestRules.find(
        (r) => r.action === 'passthrough' && (r as { passthroughMode?: string | null }).passthroughMode === 'url',
      );
      if (ptRule) {
        passthroughTarget = computePassthroughTarget(ptRule as { passthroughUrl?: string; passthroughPathMode?: string; passthroughPathPrefix?: string }, pathOnly, queryString);
        if (!passthroughTarget) {
          logger.warn(`规则 ${ptRule.id} 透传 URL 非法，降级继承上游源站`);
        }
      }
      target = passthroughTarget
        ? passthroughTarget
        : resolvedSite
          ? new URL(
              upstreamPathFor(resolvedSite, pathOnly) + (queryString ? `?${queryString}` : ''),
              ensureSlash(upstreamBase),
            )
          : buildUpstreamUrl(cfg.upstreamBase, pathOnly, queryString);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error(`目标地址非法: ${msg}`);
      sendJson(res, 400, { status: 400, msg: 'blocked_by_scope', data: null });
      await trafficService.record({
        method,
        path: pathOnly,
        query: queryString || null,
        reqHeaders: incomingHeaders,
        reqBody: reqBodyBuf,
        reqContentType,
        status: 400,
        respHeaders: {},
        respBody: Buffer.from('{"status":400}'),
        respContentType: 'application/json',
        durationMs: Date.now() - started,
        matchedRuleId: appliedRuleId(),
        matchedRules: traceFor(),
        upstreamUrl: null,
        timingRuleMs: t1 - started,
        errorType: 'bad_target',
        errorMessage: msg,
        clientIp,
        deviceIds,
        hitRuleIds,
        timingInboundTlsMs,
        wafHit,
        userName: known?.userName ?? null,
        accountKey: accountKeyOut,
        deviceKey: deviceKeyOut,
        tokenHash,
        kind,
        siteId: resolvedSite?.id ?? null,
        siteName: resolvedSite?.name ?? null,
        note: 'bad_target',
      });
      return;
    }

    // ---------- 是否必须读响应体（决定压缩策略与流式通路） ----------
    // 只要规则可能触碰 body，或站点开了缓存，就必须拿到解压后的原文：
    // 此时强制 accept-encoding: identity（否则 gzip 体无法改写）。
    // 纯透传请求则原样透传客户端的 Accept-Encoding，让上游压缩生效、字节直接流回客户端。
    const bodyAffecting = hasBodyAffectingRule(rewriteCandidates) || conditionReadsBody(rewriteCandidates);
    const mustReadBody = bodyAffecting || Boolean(resolvedSite?.cacheEnabled);

    // ---------- 请求头 ----------
    let fwdHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (SKIP_REQUEST_HEADERS.has(key)) continue;
      if (Array.isArray(v)) fwdHeaders[key] = v.join(', ');
      else if (typeof v === 'string') fwdHeaders[key] = v;
    }
    if (mustReadBody) {
      fwdHeaders['accept-encoding'] = 'identity';
    } else if (typeof req.headers['accept-encoding'] === 'string') {
      // 不需要读 body：保留客户端的压缩偏好，上游可回 gzip，代理只搬字节
      fwdHeaders['accept-encoding'] = req.headers['accept-encoding'];
    }

    // 网关标准转发头
    if (clientIp) fwdHeaders['x-forwarded-for'] = clientIp;
    // 以实际 socket 是否加密为准：both 模式下同一站点 80 明文 / 443 TLS 都会进来
    const incomingTls = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    fwdHeaders['x-forwarded-proto'] = incomingTls ? 'https' : 'http';
    fwdHeaders['x-forwarded-host'] = String(req.headers.host ?? '');
    if (!resolvedSite || !resolvedSite.preserveHost) {
      fwdHeaders['host'] = target.host;
    }
    if (resolvedSite) {
      const extra = fromJsonText<Record<string, string>>(resolvedSite.extraHeaders, {});
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === 'string') fwdHeaders[k.toLowerCase()] = v;
      }
    }

    // ---------- 请求改写（头 + 步骤） ----------
    // 所有改写异常一律吞掉：改写是增强能力，绝不能打断转发。
    // rewriteMode 生效：按每条规则的模式决定跑哪些能力（legacyFields/headers/steps）。
    const reqRewriteRules = rewriteRules.filter((r) => capabilitiesOf(r.rewriteMode).headers || capabilitiesOf(r.rewriteMode).steps || capabilitiesOf(r.rewriteMode).legacyFields);
    const allSteps = reqRewriteRules
      .filter((r) => capabilitiesOf(r.rewriteMode).steps)
      .flatMap((r) => parseRewriteSteps(r.rewriteSteps));
    const initialVars: Record<string, string> = {};
    for (const r of reqRewriteRules) Object.assign(initialVars, parseStringMap(r.rewriteVariables));
    const rewriteCtx: RewriteContext = {
      clientIp,
      method,
      path: pathOnly,
      query: queryParams,
      reqHeaders: toHeaderMap(req.headers as Record<string, unknown>),
      resHeaders: {},
      resBody: '',
      user: known
        ? { accountKey: known.accountKey, userName: known.userName, deviceKey: known.deviceKey }
        : null,
      vars: initialVars,
    };
    const reqWs: RewriteWorkspace = {
      reqHeaders: fwdHeaders,
      resHeaders: {},
      resBodyBuf: '',
      vars: initialVars,
    };
    try {
      for (const rwRule of reqRewriteRules) {
        if (!capabilitiesOf(rwRule.rewriteMode).headers) continue;
        const cfg = fromJsonText<ReqHeaderConfig | null>(rwRule.rewriteReqHeaders, null);
        if (cfg && typeof cfg === 'object' && cfg.mode) {
          reqWs.reqHeaders = applyHeaderRewrite(reqWs.reqHeaders, cfg, rewriteCtx, 'req');
        }
      }
      runRewriteSteps(
        allSteps.filter(isRequestStep),
        reqWs,
        rewriteCtx,
      );
    } catch (e) {
      logger.warn(`请求改写失败，按原头转发: ${String(e)}`);
    }
    fwdHeaders = reqWs.reqHeaders;
    rewriteCtx.reqHeaders = fwdHeaders;

    const reqBodyRule = [...reqRewriteRules]
      .reverse()
      .find((r) => capabilitiesOf(r.rewriteMode).legacyFields && r.rewriteReqBody != null && r.rewriteReqBody !== '');
    let effectiveReqBody = reqBodyBuf;
    if (reqBodyRule && reqBodyRule.rewriteReqBody) {
      effectiveReqBody = Buffer.from(reqBodyRule.rewriteReqBody, 'utf8');
    }
    if (method !== 'GET' && method !== 'HEAD') {
      fwdHeaders['content-length'] = String(effectiveReqBody?.length ?? 0);
    }

    // ---------- 响应缓存（命中即回，不打上游） ----------
    // 键包含站点 id + method + 完整 URL；只有站点开启 cacheEnabled 时才查。
    // v0.11.8 安全前置：带凭证（Authorization / Cookie）或显式 no-store 的请求一律不走缓存。
    // 旧实现只判「GET + 200 + 无 set-cookie」，于是「令牌走 header」的接口
    // 上游不会回 set-cookie，用户 A 的 200 JSON 会被缓存后发给用户 B —— 这是越权。
    // v2.0.0-a14：CDN 策略化键。仅在站点已开启缓存时覆盖键策略与 TTL，
    // 安全前置（凭证/no-store 不走缓存）保持不变——不放宽任何缓存资格。
    let cacheKey = buildCacheKey(resolvedSite?.id ?? null, method, target.href);
    let cacheTtlSeconds = Math.max(1, resolvedSite?.cacheTtl ?? 60);
    // v2.0.0-b2 二期：SWR 宽限期（0 = 关闭）与 Vary 策略（strict | accept-language）
    let cacheStaleSeconds = 0;
    let cacheVaryMode: 'strict' | 'accept-language' = 'strict';
    const cacheAllowed =
      Boolean(resolvedSite?.cacheEnabled) && !hasCredentials(incomingHeaders) && !forbidsCache(incomingHeaders);
    if (cacheAllowed && cdn) {
      try {
        const matched = await cdn.matchPolicy(resolvedSite?.id ?? null, pathOnly);
        if (matched) {
          const acceptLanguage =
            typeof incomingHeaders['accept-language'] === 'string' ? incomingHeaders['accept-language'] : '';
          cacheKey = cdn.cacheKey(
            resolvedSite?.id ?? null,
            method,
            target.href,
            pathOnly,
            queryString || '',
            matched,
            acceptLanguage,
          );
          cacheTtlSeconds = Math.max(1, matched.ttlSeconds);
          cacheStaleSeconds = Math.max(0, matched.staleSeconds ?? 0);
          cacheVaryMode = matched.policy.varyMode ?? 'strict';
        }
      } catch (e) {
        logger.warn(`CDN 规则匹配失败，回退默认缓存键: ${String(e)}`);
      }
    }
    if (cacheAllowed) {
      try {
        const hit = responseCache.get(cacheKey);
        if (hit) {
          res.statusCode = hit.status;
          for (const [k, v] of Object.entries(hit.headers)) {
            if (k.toLowerCase() === 'content-length') continue;
            if (!isSafeHeaderValue(v)) continue;
            res.setHeader(k, v);
          }
          // 二期 SWR：宽限期内命中的过期条目回 STALE，下一次请求回源刷新
          res.setHeader('x-cache', hit.stale ? 'STALE' : 'HIT');
          res.setHeader('content-length', String(hit.body.length));
          res.end(hit.body);

          await trafficService
            .record({
              method,
              path: pathOnly,
              query: queryString || null,
              reqHeaders: incomingHeaders,
              reqBody: reqBodyBuf,
              reqContentType,
              status: hit.status,
              respHeaders: { ...hit.headers, 'x-cache': hit.stale ? 'STALE' : 'HIT' },
              respBody: hit.body,
              respContentType: typeof hit.headers['content-type'] === 'string' ? hit.headers['content-type'] : null,
              durationMs: Date.now() - started,
              matchedRuleId: appliedRuleId(),
        matchedRules: traceFor(),
              upstreamUrl: target.href,
              reqSize: reqBodyBuf?.length ?? 0,
              respSize: hit.body.length,
              clientIp,
              deviceIds,
              hitRuleIds,
              timingInboundTlsMs,
              wafHit,
              userName: known?.userName ?? null,
              accountKey: accountKeyOut,
              deviceKey: deviceKeyOut,
              tokenHash,
              kind,
              siteId: resolvedSite?.id ?? null,
              siteName: resolvedSite?.name ?? null,
              note: 'cache_hit',
            })
            .catch((e) => logger.warn(`缓存命中记录失败: ${String(e)}`));
          return;
        }
      } catch (e) {
        // 缓存故障绝不能影响转发
        logger.warn(`响应缓存读取失败，按未命中处理: ${String(e)}`);
      }
    }

    const t2 = Date.now();
    // 客户端断开即中断上游：别再为没人要的响应白跑一趟（审计 K4）
    const abortCtl = new AbortController();
    if (typeof res.on === 'function') {
      res.on('close', () => {
        if (!res.writableEnded) abortCtl.abort();
      });
    }
    let up: Awaited<ReturnType<typeof requestUpstreamStream>>;
    try {
      // 统一走流式接口（v0.11.8）：拿到 IncomingMessage 后再决定「缓冲」还是「直接 pipe」。
      // 旧实现只能缓冲，SSE / 大文件 / 分块响应全部不可用。
      up = await requestUpstreamStream(target, {
        method,
        headers: fwdHeaders,
        body: method === 'GET' || method === 'HEAD' ? null : (effectiveReqBody ?? null),
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
        servername: resolvedSite?.preserveHost ? String(req.headers.host ?? '').split(':')[0] : undefined,
        signal: abortCtl.signal,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const err = classifyError(e);
      logger.error(`上游请求失败 ${target.href}: ${msg}`);
      if (!res.headersSent) sendJson(res, 502, { status: 502, msg: 'upstream_error', data: null });
      await trafficService.record({
        method,
        path: pathOnly,
        query: queryString || null,
        reqHeaders: incomingHeaders,
        reqBody: reqBodyBuf,
        reqContentType,
        status: 502,
        respHeaders: {},
        respBody: Buffer.from('{"status":502,"msg":"upstream_error"}'),
        respContentType: 'application/json',
        durationMs: Date.now() - started,
        matchedRuleId: appliedRuleId(),
        matchedRules: traceFor(),
        upstreamUrl: target.href,
        timingRuleMs: t1 - started,
        timingUpstreamMs: Date.now() - t2,
        reqSize: reqBodyBuf?.length ?? 0,
        respSize: 0,
        errorType: err.type,
        errorMessage: msg,
        clientIp,
        deviceIds,
        hitRuleIds,
        timingInboundTlsMs,
        wafHit,
        timingDnsMs: 0,
        timingTcpMs: 0,
        timingTlsMs: 0,
        timingTtfbMs: 0,
        timingDownloadMs: 0,
        connectionReused: false,
        userName: known?.userName ?? null,
        accountKey: accountKeyOut,
        deviceKey: deviceKeyOut,
        tokenHash,
        kind,
        siteId: resolvedSite?.id ?? null,
        siteName: resolvedSite?.name ?? null,
        note: 'upstream_error',
      });
      return;
    }

    const respContentType = typeof up.headers['content-type'] === 'string' ? up.headers['content-type'] : null;

    // ---------- 流式通路（v0.11.8） ----------
    // 判定：不需要读 body（无 body 规则、无缓存）+ 不是 JSON + 不是会话/状态端点。
    // JSON 仍走缓冲：身份补全、登录落库、状态码改写都依赖解析后的对象，且 JSON 体通常很小。
    // 其余（SSE / 文件下载 / 图片 / 视频 / octet-stream / 大 HTML）一律边收边发。
    const identityNeedsJson =
      protocol.isSessionEndpoint(pathOnly) ||
      protocol.isStatusEndpoint(pathOnly) ||
      (respContentType ?? '').toLowerCase().includes('json');
    const canStreamClient =
      typeof (res as { write?: unknown }).write === 'function' &&
      typeof (res as { flushHeaders?: unknown }).flushHeaders === 'function';
    const streamable = canStreamClient && !mustReadBody && !identityNeedsJson && !isJsonContentType(respContentType);

    if (streamable) {
      await streamToClient(up, res, started, t2, {
        method,
        pathOnly,
        queryString,
        incomingHeaders,
        reqBodyBuf,
        reqContentType,
        clientIp,
        deviceIds,
        hitRuleIds,
        timingInboundTlsMs,
        wafHit,
        kind,
        resolvedSite,
        known,
        accountKeyOut,
        deviceKeyOut,
        tokenHash,
        matchedRuleId: appliedRuleId(),
        matchedRules: traceFor(),
        targetHref: target.href,
        timingRuleMs: t1 - started,
        origReqHeaders: fwdHeaders,
        origReqBody: method === 'GET' || method === 'HEAD' ? null : (effectiveReqBody ?? null),
      });
      return;
    }

    // ---------- 缓冲通路：读完整 body 后继续走改写 / 身份补全 ----------
    let buf: Buffer;
    try {
      buf = await collectStream(up.stream, PROXY_RES_LIMIT);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const err = classifyError(e);
      logger.error(`上游响应体读取失败 ${target.href}: ${msg}`);
      if (!res.headersSent) sendJson(res, 502, { status: 502, msg: 'upstream_error', data: null });
      await trafficService
        .record({
          method,
          path: pathOnly,
          query: queryString || null,
          reqHeaders: incomingHeaders,
          reqBody: reqBodyBuf,
          reqContentType,
          status: 502,
          respHeaders: {},
          respBody: Buffer.from('{"status":502,"msg":"upstream_error"}'),
          respContentType: 'application/json',
          durationMs: Date.now() - started,
          matchedRuleId: appliedRuleId(),
          matchedRules: traceFor(),
          upstreamUrl: target.href,
          timingRuleMs: t1 - started,
          timingUpstreamMs: Date.now() - t2,
          reqSize: reqBodyBuf?.length ?? 0,
          respSize: 0,
          errorType: err.type,
          errorMessage: msg,
          clientIp,
          deviceIds,
          hitRuleIds,
          timingInboundTlsMs,
          wafHit,
          connectionReused: up.reused,
          userName: known?.userName ?? null,
          accountKey: accountKeyOut,
          deviceKey: deviceKeyOut,
          tokenHash,
          kind,
          siteId: resolvedSite?.id ?? null,
          siteName: resolvedSite?.name ?? null,
          note: 'upstream_error',
        })
        .catch(() => undefined);
      return;
    }
    const upTiming = await up.timing;

    // ---------- 响应期条件 ----------
    // 引用 status / 响应头 / 响应体的规则只有到这一步才有值可判；
    // 判定异常一律 fail-open（保留该规则），绝不因条件写坏丢掉改写。
    // 候选集来自 rewriteCandidates（与条件阶段解耦），所以带响应条件的 rewrite 规则
    // 不会再在请求期被踢掉后无法恢复。
    let responseRules = rewriteCandidates;
    let resSubject: CondSubject | null = null;
    try {
      resSubject = {
        status: up.status,
        method,
        path: pathOnly,
        query: queryParams,
        reqHeaders: reqSubject.reqHeaders,
        resHeaders: toHeaderMap(up.headers as Record<string, unknown>),
        resBody: buf.toString('utf8'),
        reqBody: reqBodyText ?? '',
        user: reqSubject.user,
        clientIp,
        vars: { ...initialVars },
      };
      const subject = resSubject;
      const requestPassed = new Set(rewriteRules.map((r) => r.id));
      responseRules = rewriteCandidates.filter((rule) => {
        const node = parseCondition(rule.condition);
        if (conditionStage(node) === 'response') {
          // 响应条件：此刻才判定，不通过就不在响应期执行
          return evalCondition(node, subject);
        }
        // 请求阶段条件：沿用请求期判定结果（未通过的规则请求期已被剔除）
        return requestPassed.has(rule.id);
      });
    } catch (e) {
      logger.warn(`响应期条件判定异常，按原样改写: ${String(e)}`);
    }

    // ---------- 响应改写（按 priority 链式叠加） ----------
    // v0.10.0：不再以 content-type 为前提整体跳过。头改写永远可做；
    // 体改写分两类：JSON patch 仍需 JSON，regex/script 的文本改写对任意文本类 content-type 生效。
    let outBuf = buf;
    let skippedNonJson = false;
    const bodyWritable = canRewriteBody(respContentType);
    const jsonBody = isJsonContentType(respContentType);
    if (responseRules.length > 0 && !bodyWritable) {
      // 只有二进制体才记 skipped：头改写/步骤仍会照常执行
      skippedNonJson = true;
    }
    if (responseRules.length > 0 && bodyWritable && jsonBody) {
      for (const rwRule of responseRules) {
        if (!capabilitiesOf(rwRule.rewriteMode).legacyFields) continue;
        try {
          let current = outBuf;
          const jsonPatch = fromJsonText<Record<string, unknown> | null>(rwRule.rewriteJsonPatch, null);
          if (jsonPatch && Object.keys(jsonPatch).length > 0) {
            const patched = applyJsonPatch(current, jsonPatch);
            if (patched) current = patched;
          }
          const shallowPatch = fromJsonText<Record<string, unknown>>(rwRule.rewritePatch, {});
          if (Object.keys(shallowPatch).length > 0) {
            const parsed = JSON.parse(current.toString('utf8')) as Record<string, unknown>;
            current = Buffer.from(JSON.stringify({ ...parsed, ...shallowPatch }), 'utf8');
          }
          outBuf = current;
        } catch (e) {
          logger.warn(`规则 ${rwRule.id} rewrite 解析失败: ${String(e)}`);
        }
      }
    }

    // 登录失效码改写
    let loginExpiredRewritten = false;
    if (cfg.loginExpiredStatus != null && (respContentType ?? '').toLowerCase().includes('json')) {
      try {
        const parsed = JSON.parse(outBuf.toString('utf8')) as SessionEnvelope;
        if (parsed.status === cfg.loginExpiredStatus) {
          parsed.msg = cfg.loginExpiredMessage ?? protocol.envelope.loginExpired.msg;
          outBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
          loginExpiredRewritten = true;
        }
      } catch {
        /* 非 JSON */
      }
    }

    // ---------- 身份补全（用上游原始响应，不用改写后的） ----------
    let resolvedIdentity = known;
    if ((respContentType ?? '').includes('json')) {
      try {
        const env = JSON.parse(buf.toString('utf8')) as SessionEnvelope;
        const hitIdentity = identityRunner.onJsonResponse(effectiveMod, ctx, env, {
          token: hint.token,
          deviceKey: hint.deviceKey,
          isSessionEndpoint: protocol.isSessionEndpoint(pathOnly),
          isStrategy: /getUserStrategy/i.test(pathOnly),
        });
        if (hitIdentity) resolvedIdentity = hitIdentity;
      } catch {
        /* 非 JSON */
      }
    }

    // 登录会话落库（响应发出后再写，不占客户端等待）
    let loginSession: { accountKey: string; userName: string | null; deviceKey: string | null; token: string | null } | null =
      null;
    if (protocol.isSessionEndpoint(pathOnly) && (respContentType ?? '').includes('json')) {
      try {
        const env = JSON.parse(buf.toString('utf8')) as SessionEnvelope;
        loginSession = identityRunner.loginRecord(effectiveMod, env, { token: hint.token, deviceKey: hint.deviceKey });
      } catch {
        /* 非 JSON */
      }
    }

    // ---------- 响应改写（头 + 步骤） ----------
    // 先把上游头收集为纯字符串映射，setHeader 之前完成改写，最后统一重算 content-length。
    const resHeadersRaw: Record<string, string> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      const key = k.toLowerCase();
      if (SKIP_RESPONSE_HEADERS.has(key) || key === 'set-cookie') continue;
      if (v === undefined) continue;
      resHeadersRaw[key] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    const setCookies = up.headers['set-cookie'];
    const cookieList = setCookies ? (Array.isArray(setCookies) ? setCookies : [setCookies]) : null;

    // 响应期步骤必须基于 responseRules（含响应条件规则）重新计算：
    // allSteps 是请求期基于 reqRewriteRules 算的，响应条件规则的步骤根本不在里面。
    const resSteps = responseRules
      .filter((r) => capabilitiesOf(r.rewriteMode).steps)
      .flatMap((r) => parseRewriteSteps(r.rewriteSteps));
    const resWs: RewriteWorkspace = {
      reqHeaders: fwdHeaders,
      resHeaders: resHeadersRaw,
      resBodyBuf: outBuf.toString('utf8'),
      vars: reqWs.vars,
    };
    rewriteCtx.resHeaders = resHeadersRaw;
    rewriteCtx.resBody = resWs.resBodyBuf;
    rewriteCtx.vars = resWs.vars;
    try {
      for (const rwRule of responseRules) {
        if (!capabilitiesOf(rwRule.rewriteMode).headers) continue;
        const cfg = fromJsonText<ResHeaderConfig | null>(rwRule.rewriteResHeaders, null);
        if (cfg && typeof cfg === 'object' && cfg.mode) {
          resWs.resHeaders = applyHeaderRewrite(resWs.resHeaders, cfg, rewriteCtx, 'res');
        }
      }
      // 二进制体不跑体改写步骤（jsonPath/script setBody），但头改写步骤照常
      const responseSteps = bodyWritable
        ? resSteps.filter(isResponseStep)
        : resSteps.filter((s) => isResponseStep(s) && s.op !== 'jsonPath' && s.op !== 'script');
      runRewriteSteps(responseSteps, resWs, rewriteCtx);
      rewriteCtx.resBody = resWs.resBodyBuf;
      outBuf = Buffer.from(resWs.resBodyBuf, 'utf8');
    } catch (e) {
      logger.warn(`响应改写失败，按原样回写: ${String(e)}`);
    }
    const respHeadersOut = resWs.resHeaders;

    // ---------- 回写 ----------
    // overrideStatus 命中时以规则为准（低优先级先被选中，高优先级最终覆盖）
    const outStatus = pickOverrideStatus(resSubject, 'response') ?? up.status;
    res.statusCode = outStatus;
    for (const [k, v] of Object.entries(respHeadersOut)) {
      if (!isSafeHeaderValue(v)) {
        logger.warn(`丢弃非法上游响应头 ${k}（含 CR/LF/NUL）`);
        continue;
      }
      res.setHeader(k, v);
    }
    // cookie 由代理原样透传，不受头改写影响
    if (cookieList) {
      res.setHeader('set-cookie', cookieList);
      respHeadersOut['set-cookie'] = cookieList.join('; ');
    }
    res.setHeader('content-length', String(outBuf.length));
    res.end(outBuf);

    // ---------- 写响应缓存 ----------
    // 条件：站点开启缓存 + GET + 200 + 上游无 set-cookie + content-type 非流式 + body ≤ 512KB
    if (
      cacheAllowed &&
      isCacheable(method, outStatus, up.headers, incomingHeaders, { varyMode: cacheVaryMode }) &&
      isCacheableBody(outBuf, cdn?.maxBodyBytes)
    ) {
      try {
        const ttl = cacheTtlSeconds;
        const now = Date.now();
        responseCache.set(
          {
            key: cacheKey,
            status: outStatus,
            headers: { ...respHeadersOut },
            body: outBuf,
            storedAt: now,
            expiresAt: now + ttl * 1000,
            siteId: resolvedSite?.id ?? null,
          },
          ttl,
          cacheStaleSeconds,
        );
      } catch (e) {
        logger.warn(`写入响应缓存失败: ${String(e)}`);
      }
    }

    const t4 = Date.now();

    if (loginSession) {
      try {
        await sessions.upsertActive({
          accountKey: loginSession.accountKey,
          userName: loginSession.userName,
          deviceKey: loginSession.deviceKey,
          deviceId: pendingDeviceId,
          // 头脱敏关闭时存原文（默认），开启时退回 MASK，行为与旧版一致
          token: loginSession.token ? (cfg.maskSensitiveHeaders ? MASK : loginSession.token) : null,
          // 令牌追踪与"头脱敏"解耦：脱敏开=只落哈希（库里无明文，仍可按令牌归并），关=落原文
          authToken: loginSession.token,
          storeTokenHashOnly: cfg.maskSensitiveHeaders,
          source: 'client',
        });
      } catch (e) {
        logger.warn(`会话记录失败: ${String(e)}`);
      }
    }

    const geo = await geoPromise;

    // v0.11.1：getUserStatus 登录态探测。
    // 客户端语义（com.boeyu.launcher WebService.queryUserState）：status=101 → logoffUser，
    // 清本地 token。服务端同步：把该 Authorization 对应会话的 authToken 置空并置为下线，
    // 之后同一令牌再来请求就匹配不到会话，不会再被当成在线用户。
    if (protocol.isStatusEndpoint(pathOnly) && (respContentType ?? '').includes('json')) {
      try {
        const env = JSON.parse(buf.toString('utf8')) as {
          status?: number;
          msg?: string;
          data?: { userToken?: string };
        };
        if (env.status === 101) {
          const cleared = await sessions.clearAuthToken(hint.token, env.msg ?? null);
          if (cleared > 0) logger.log(`getUserStatus 判定登录失效，已清空令牌绑定（${cleared} 条）`);
        } else if (env.status === 200 && env.data?.userToken && hint.token && env.data.userToken !== hint.token) {
          // 上游换发了新 token：把会话绑到新令牌上，旧令牌自然失效
          await sessions.bindAuthToken(known?.userName ?? '', env.data.userToken);
        }
      } catch {
        /* 非 JSON：交给流量落库，不做会话处理 */
      }
    }

    // v0.9.6：设备号反查真人——此时响应已 res.end，5s 超时不会阻塞客户端；
    // 反查失败 deviceResolution.ok=false，下面仍按 did 落库（不丢记录）。
    let deviceResolution: DeviceIdentityResolution | null = null;
    if (pendingDeviceId) {
      try {
        deviceResolution = identityMerge ? await identityMerge.resolve(pendingDeviceId) : null;
      } catch (e) {
        logger.warn(`设备号自动反查异常(${pendingDeviceId})，按待识别落库: ${String(e)}`);
      }
    }
    const resolvedAccountKey =
      resolvedIdentity?.accountKey && !isShortDeviceId(resolvedIdentity.accountKey) ? resolvedIdentity.accountKey : null;

    // v0.11.3：只带 uid 的业务请求（userLogoutControl / 日志上报 / 锁屏轮询）没有真人线索。
    // 内存 byAccount 索引在服务重启或未捕获登录响应时为空，拿不到 userName。
    // 这里用 uid 从持久化会话表反查真人，补到流量行，前端详情就能显示用户名而非裸 uid。
    const effectiveAccountKey = deviceResolution?.accountKey ?? resolvedAccountKey ?? accountKeyOut;
    const accountUserName = await sessions.findUserNameByAccountKey(effectiveAccountKey);
    const effectiveUserName =
      deviceResolution?.userName ?? resolvedIdentity?.userName ?? accountUserName ?? pendingDeviceId ?? null;

    const log = await trafficService.record({
      method,
      path: pathOnly,
      query: queryString || null,
      reqHeaders: incomingHeaders,
      reqBody: reqBodyBuf,
      reqContentType,
      status: outStatus,
      respHeaders: respHeadersOut,
      respBody: outBuf,
      respContentType,
      durationMs: t4 - started,
      matchedRuleId: appliedRuleId(),
      matchedRules: traceFor(),
      upstreamUrl: target.href,
      timingRuleMs: t1 - started,
      timingUpstreamMs: upTiming.totalMs,
      timingBodyMs: upTiming.downloadMs,
      reqSize: reqBodyBuf?.length ?? 0,
      respSize: outBuf.length,
      clientIp,
      clientIpGeo: geo ? `${geo.country}${geo.region ? ' ' + geo.region : ''}${geo.city ? ' ' + geo.city : ''}`.trim() : '',
      upstreamIp: up.remoteIp,
      upstreamPort: up.remotePort,
      listenIp,
      listenPort: localPort,
      egressIp: await egressIpPromise,
      httpVersion: up.httpVersion,
      tlsVersion: up.tlsVersion,
      timingDnsMs: upTiming.dnsMs,
      timingTcpMs: upTiming.tcpMs,
      timingTlsMs: upTiming.tlsMs,
      timingTtfbMs: upTiming.ttfbMs,
      timingDownloadMs: upTiming.downloadMs,
      connectionReused: up.reused,
      // 真人优先：设备号反查 > 响应补全 > uid 反查真人 > 裸设备号（前端标「待识别」）
      userName: effectiveUserName,
      accountKey: effectiveAccountKey,
      deviceKey: resolvedIdentity?.deviceKey ?? deviceKeyOut,
      tokenHash,
      deviceIds,
      hitRuleIds,
      timingInboundTlsMs,
      wafHit,
      kind,
      siteId: resolvedSite?.id ?? null,
      siteName: resolvedSite?.name ?? null,
      note: skippedNonJson
        ? 'skipped_non_json'
        : loginExpiredRewritten
          ? 'login_expired_rewritten'
          : outStatus !== up.status
            ? `status_override:${outStatus}`
            : responseRules.length > 1
              ? `rewrite×${responseRules.length}`
              : undefined,
    });
    // v0.9.6：反查成功后批量归集历史行（当前行已落库，同一 WHERE 一并覆盖）。
    // fire-and-forget：归集失败只记日志，绝不影响本请求或后续请求。
    if (pendingDeviceId && deviceResolution?.ok && deviceResolution.accountKey) {
      void identityMerge?.mergeHistory(pendingDeviceId, deviceResolution).catch((e) => {
        logger.warn(`历史身份归集异常(${pendingDeviceId}): ${String(e)}`);
      });
    }

    // deviceId 绑定（F10.5）：响应发出后 fire-and-forget，失败静默，绝不影响转发。
    if (deviceIds.length > 0) {
      const geoText = geo ? `${geo.country}${geo.region ? ' ' + geo.region : ''}${geo.city ? ' ' + geo.city : ''}`.trim() : '';
      void deviceIdentityService
        .observe(deviceIds, clientIp, geoText, {
          accountKey: effectiveAccountKey,
          userName: effectiveUserName,
          deviceKey: resolvedIdentity?.deviceKey ?? deviceKeyOut,
        })
        .catch(() => undefined);
    }
    // 活凭证只进内存（30min LRU），供 R4 重放预填与 R12 踢人复用；绝不落库明文
    if (log) {
      try {
        const auth = typeof incomingHeaders.authorization === 'string' ? incomingHeaders.authorization : null;
        liveCredentials.put(log.id, { headers: toHeaderMap(incomingHeaders as Record<string, unknown>), token: auth });
      } catch (e) {
        logger.warn(`活凭证缓存失败: ${String(e)}`);
      }
    }

    logger.debug(
      `${method} ${queryOnly} -> ${up.status} (${Date.now() - started}ms, site=${resolvedSite?.name ?? 'default'})`,
    );
  };
}

/** express IncomingHttpHeaders → 纯字符串映射（数组取第一项） */
function toHeaderMap(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') continue;
    if (typeof value === 'string') out[lower] = value;
    else if (Array.isArray(value) && typeof value[0] === 'string') out[lower] = value[0];
  }
  return out;
}

/** 从规则 JSON 文本解析步骤数组；非法元素直接过滤 */
function parseRewriteSteps(raw: string | null | undefined): RewriteStep[] {
  const parsed = fromJsonText<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (s): s is RewriteStep => !!s && typeof s === 'object' && typeof (s as { op?: unknown }).op === 'string',
  );
}

/**
 * 把流收成 Buffer（缓冲通路用）。
 * 超过上限立即销毁并抛 EUPSTREAM_TOO_LARGE，与旧 requestUpstream 的语义一致。
 */
function collectStream(stream: Readable, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let done = false;
    stream.on('data', (c: Buffer) => {
      received += c.length;
      if (received > maxBytes) {
        done = true;
        stream.destroy(
          Object.assign(new Error(`upstream body exceeds ${maxBytes} bytes`), {
            code: 'EUPSTREAM_TOO_LARGE',
          }),
        );
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
    stream.on('close', () => {
      if (done) return;
      done = true;
      reject(
        Object.assign(new Error('upstream stream closed before end'), {
          code: 'ECONNRESET',
        }),
      );
    });
  });
}

/** 原生 ServerResponse 没有 express 的 status/json，这里补一个 */
function sendJson(res: Response, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(text, 'utf8')));
  res.end(text);
}

function ensureSlash(base: string): string {
  return base.endsWith('/') ? base : base + '/';
}

/** 请求体上限：默认 32MB（PROXY_MAX_REQ_BYTES 可调）。超限直接 413，不再无限缓冲（审计 H-3） */
const PROXY_REQ_LIMIT = (() => {
  const n = Number(process.env.PROXY_MAX_REQ_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 32 * 1024 * 1024;
})();

class BodyTooLargeError extends Error {
  constructor() {
    super('proxy request body too large');
  }
}

/** 读取请求体；express 已解析过就直接复用；超过 limit 抛 BodyTooLargeError */
async function readBody(req: Request, limit: number): Promise<Buffer> {
  const cached = (req as Request & { body?: unknown }).body;
  if (Buffer.isBuffer(cached)) return cached;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > limit) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** 丢弃剩余请求体（413 后让客户端能收到响应） */
function discardRequest(req: Request): void {
  req.removeAllListeners('data');
  req.removeAllListeners('end');
  req.resume();
}

/**
 * 第6条：真正「不响应」的丢弃（blackhole）。
 *
 * 旧实现在 silent 模式下直接 `socket.destroy()`——那是「关闭连接」，客户端会立刻
 * 收到 FIN/RST 并知道被拒；用户要的是「不响应」：连接保持打开、一个字节都不回，
 * 客户端只能一直等到自己超时（防火墙 silent drop 语义）。
 *
 * 为避免连接永久占用 fd，服务端设一个兜底定时器（默认 30s）静默断开；
 * 客户端提前断开时清掉定时器。注意：这里绝不能调用 res.end()/writeHead()，
 * 否则就变成有响应了。
 */
const DROP_HANG_MS = 30_000;
function blackhole(req: Request, res?: Response): void {
  const socket = req.socket as (typeof req.socket & {
    setTimeout?: (ms: number) => void;
    once?: (event: string, cb: () => void) => void;
  }) | undefined;
  if (!socket || socket.destroyed) return;
  // 关闭 socket 层超时，防止 Node 隐式结束响应；不调用 res.end()/writeHead()
  try {
    socket.setTimeout?.(0);
    res?.setTimeout?.(0);
  } catch {
    /* 忽略 */
  }
  // 兜底：极端情况下客户端永不超时，30s 后静默释放 fd
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, DROP_HANG_MS);
  timer.unref?.();
  const cleanup = (): void => clearTimeout(timer);
  // 鸭子类型 socket（单测桩）可能没有 once 方法，防御式调用
  socket.once?.('close', cleanup);
  socket.once?.('error', cleanup);
  // 保持 socket 打开且不返回任何数据——真正「不响应」
}

/** 轻量 query 解析（不引 qs，代理只用到一层键值）；畸形 percent-encoding 保留原文不再抛错 */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseQuery(raw: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!raw) return out;
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = safeDecode(eq >= 0 ? pair.slice(0, eq) : pair);
    const v = eq >= 0 ? safeDecode(pair.slice(eq + 1)) : '';
    if (!k) continue;
    const prev = out[k];
    if (prev === undefined) out[k] = v;
    else if (Array.isArray(prev)) prev.push(v);
    else out[k] = [prev, v];
  }
  return out;
}

/**
 * 回写给客户端的头必须干净：含 CR/LF/NUL 的值直接丢弃该头，
 * 避免 Node setHeader 抛 ERR_INVALID_CHAR 导致整条请求 500（审计 L-3）。
 */
function isSafeHeaderValue(v: string): boolean {
  return !/[\r\n\0]/.test(v);
}
