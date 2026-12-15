import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { TrafficLog } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppConfigService } from '../config/app-config.service';
import { ProtocolService } from '../protocol/protocol.service';
import { TrafficService } from '../traffic/traffic.service';
import { buildUpstreamUrl } from '../common/ssrf';
import { fromJsonText } from '../common/json-field';
import { pickClientIp } from '../common/client-ip';
import * as liveCredentials from '../common/live-credentials';
import { MASK, redactHeaders } from '../common/redact';
import { normalizePath } from '../common/path';
import { looksBinary } from '../common/body';
import { requestUpstream } from '../proxy/upstream-client';

/** 重放请求体上限 2MB */
const MAX_REPLAY_BODY_BYTES = 2 * 1024 * 1024;
const REPLAY_TIMEOUT_MS = 15_000;
/** 这些头由本机重算，不沿用原始记录 */
const SKIP_REPLAY_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding']);
const ALLOWED_REPLAY_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']);

export interface ReplayInput {
  /** 有则用原始记录做默认值（method / path / query / headers / body） */
  trafficId?: string;
  method?: string;
  /** 不带前导 / */
  path?: string;
  query?: string;
  headers?: Record<string, string>;
  /** 文本；二进制请前端传 base64 + bodyBase64=true */
  body?: string;
  bodyBase64?: boolean;
}

export interface ReplayResult {
  status: number;
  headers: Record<string, string>;
  /** utf8 文本（二进制时为空串，内容在 bodyBase64） */
  body: string;
  bodyBase64: string | null;
  isBinary: boolean;
  durationMs: number;
  timing: {
    dnsMs: number;
    tcpMs: number;
    tlsMs: number;
    ttfbMs: number;
    downloadMs: number;
    totalMs: number;
  };
  upstreamUrl: string;
}

/**
 * 流量重放：把一条历史请求按原样（或按用户改动后的样子）重新打到上游。
 *
 * 安全边界：
 * - 目标 URL 一律用 buildUpstreamUrl 生成，SSRF 校验范围限定在 UPSTREAM_BASE 内；
 * - 请求体上限 2MB；
 * - 控制台鉴权 + HMAC 由守卫 / 中间件覆盖。
 */
@Controller('replay')
@UseGuards(JwtAuthGuard)
export class ReplayController {
  constructor(
    private readonly traffic: TrafficService,
    private readonly config: AppConfigService,
    private readonly protocol: ProtocolService,
  ) {}

  /**
   * R4 预填：优先取内存中的活凭证（30min 内真实头，含 authorization）；
   * 过期后只返回脱敏头，并剔除值为 '***' 的项，由前端提示手动补全。
   * 鉴权：控制器 JwtAuthGuard + /replay 前缀的 HMAC 中间件。
   */
  @Get(':id/headers')
  async replayHeaders(@Param('id') id: string): Promise<{ headers: Record<string, string>; complete: boolean }> {
    const live = liveCredentials.get(id);
    if (live) return { headers: { ...live.headers }, complete: true };

    const source = await this.traffic.findById(id);
    const stored = fromJsonText<Record<string, unknown>>(source?.reqHeaders, {});
    // v0.11.1：头脱敏关闭时库里就是原文，直接回填（complete=true），不再二次打码
    const cfg = await this.config.get();
    const visible = cfg.maskSensitiveHeaders ? redactHeaders(stored) : stored;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(visible)) {
      const lower = key.toLowerCase();
      if (SKIP_REPLAY_HEADERS.has(lower)) continue;
      if (typeof value !== 'string' || value === MASK) continue;
      headers[lower] = value;
    }
    return { headers, complete: !cfg.maskSensitiveHeaders };
  }

  @Post()
  @HttpCode(200)
  async replay(@Body() input: ReplayInput, @Req() req: Request): Promise<ReplayResult> {
    const source = input?.trafficId ? await this.traffic.findById(input.trafficId) : null;

    const method = this.pickMethod(input?.method ?? source?.method ?? null);
    const path = normalizePath(String(input?.path ?? source?.path ?? ''));
    if (!path) {
      throw new BadRequestException({ status: 400, msg: 'path 不能为空', data: null });
    }

    const query = this.pickQuery(input?.query ?? source?.query ?? '');
    const headers = this.buildHeaders(source, input?.headers);
    const bodyBuf = this.buildBody(input, source);
    if (bodyBuf.length > MAX_REPLAY_BODY_BYTES) {
      throw new HttpException({ status: 413, msg: 'body 超过 2MB 上限', data: null }, 413);
    }

    const upstreamBase = await this.config.getUpstreamBase();
    let target: URL;
    try {
      target = buildUpstreamUrl(upstreamBase, path, query);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new BadRequestException({ status: 400, msg: `blocked_by_scope: ${msg}`, data: null });
    }

    const hasBody = method !== 'GET' && method !== 'HEAD' && bodyBuf.length > 0;
    if (hasBody) headers['content-length'] = String(bodyBuf.length);

    const started = Date.now();
    let up: Awaited<ReturnType<typeof requestUpstream>>;
    try {
      up = await requestUpstream(target, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? null : bodyBuf.length > 0 ? bodyBuf : null,
        timeoutMs: REPLAY_TIMEOUT_MS,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.record(source, {
        method,
        path,
        query,
        reqHeaders: headers,
        reqBody: bodyBuf,
        status: 502,
        respHeaders: {},
        respBody: Buffer.from(JSON.stringify({ status: 502, msg: 'upstream_error' })),
        respContentType: 'application/json',
        durationMs: Date.now() - started,
        upstreamUrl: target.href,
        clientIp: pickClientIp(req),
        errorType: 'replay_failed',
        errorMessage: msg,
      });
      throw new HttpException({ status: 502, msg: `upstream_error: ${msg}`, data: null }, 502);
    }

    const respContentType = typeof up.headers['content-type'] === 'string' ? up.headers['content-type'] : null;
    const binary = looksBinary(respContentType, up.body, (ct) => this.protocol.isTextualContentType(ct));

    const respHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (v === undefined) continue;
      respHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }

    await this.record(source, {
      method,
      path,
      query,
      reqHeaders: headers,
      reqBody: bodyBuf,
      status: up.status,
      respHeaders,
      respBody: up.body,
      respContentType,
      durationMs: up.timing.totalMs,
      upstreamUrl: target.href,
      clientIp: pickClientIp(req),
      upstreamIp: up.remoteIp,
      upstreamPort: up.remotePort,
      httpVersion: up.httpVersion,
      tlsVersion: up.tlsVersion,
      timing: up.timing,
      reqSize: bodyBuf.length,
      respSize: up.body.length,
    });

    return {
      status: up.status,
      headers: respHeaders,
      body: binary ? '' : up.body.toString('utf8'),
      bodyBase64: binary ? up.body.toString('base64') : null,
      isBinary: binary,
      durationMs: up.timing.totalMs,
      timing: up.timing,
      upstreamUrl: target.href,
    };
  }

  /** 方法名归一：只允许常见方法，避免把任意 token 转发成奇怪的方法 */
  private pickMethod(raw: string | null): string {
    const method = String(raw ?? 'GET').toUpperCase();
    if (!ALLOWED_REPLAY_METHODS.has(method)) {
      throw new BadRequestException({ status: 400, msg: `不支持的 method: ${method}`, data: null });
    }
    return method;
  }

  private pickQuery(raw: string | null): string {
    const q = String(raw ?? '').trim();
    return q.startsWith('?') ? q.slice(1) : q;
  }

  /**
   * 请求头：原始记录（JSON 文本）→ 剔除 host / content-length / connection / accept-encoding
   * → 用户显式传入的头覆盖（允许前端按需改 UA / 自定义签名头）。
   */
  private buildHeaders(source: TrafficLog | null, override?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    const stored = fromJsonText<Record<string, unknown>>(source?.reqHeaders, {});
    for (const [k, v] of Object.entries(stored)) {
      const key = k.toLowerCase();
      if (SKIP_REPLAY_HEADERS.has(key)) continue;
      if (v === MASK) continue;
      if (Array.isArray(v)) headers[key] = v.map((x) => String(x)).join(', ');
      else if (typeof v === 'string') headers[key] = v;
      else if (typeof v === 'number' || typeof v === 'boolean') headers[key] = String(v);
    }
    for (const [k, v] of Object.entries(override ?? {})) {
      if (typeof v !== 'string' || v === MASK) continue;
      const key = k.toLowerCase();
      if (SKIP_REPLAY_HEADERS.has(key)) continue;
      headers[key] = v;
    }
    // 避免把控制台自身的鉴权头带给上游
    delete headers['x-signature'];
    delete headers['x-nonce'];
    delete headers['x-timestamp'];
    delete headers['authorization'];
    return headers;
  }

  /** 请求体：显式传入优先，否则沿用记录里的（二进制记录存的是 base64） */
  private buildBody(input: ReplayInput, source: TrafficLog | null): Buffer {
    if (typeof input?.body === 'string') {
      return input.bodyBase64
        ? Buffer.from(input.body, 'base64')
        : Buffer.from(input.body, 'utf8');
    }
    if (!source?.reqBody) return Buffer.alloc(0);
    return source.bodyIsBinary
      ? Buffer.from(source.reqBody, 'base64')
      : Buffer.from(source.reqBody, 'utf8');
  }

  /** 落一条 kind=replay 的流量，便于审计；失败不影响响应 */
  private async record(
    source: TrafficLog | null,
    data: {
      method: string;
      path: string;
      query: string;
      reqHeaders: Record<string, string>;
      reqBody: Buffer;
      status: number;
      respHeaders: Record<string, string>;
      respBody: Buffer;
      respContentType: string | null;
      durationMs: number;
      upstreamUrl: string;
      clientIp: string | null;
      upstreamIp?: string | null;
      upstreamPort?: number | null;
      httpVersion?: string | null;
      tlsVersion?: string | null;
      timing?: { dnsMs: number; tcpMs: number; tlsMs: number; ttfbMs: number; downloadMs: number; totalMs: number };
      reqSize?: number;
      respSize?: number;
      errorType?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<void> {
    const reqContentType = data.reqHeaders['content-type'] ?? null;
    await this.traffic.record({
      method: data.method,
      path: data.path,
      query: data.query || null,
      reqHeaders: data.reqHeaders,
      reqBody: data.reqBody.length > 0 ? data.reqBody : null,
      reqContentType,
      status: data.status,
      respHeaders: data.respHeaders,
      respBody: data.respBody,
      respContentType: data.respContentType,
      durationMs: data.durationMs,
      matchedRuleId: null,
      upstreamUrl: data.upstreamUrl,
      timingUpstreamMs: data.timing?.totalMs ?? null,
      timingBodyMs: data.timing?.downloadMs ?? null,
      reqSize: data.reqSize ?? data.reqBody.length,
      respSize: data.respSize ?? data.respBody.length,
      errorType: data.errorType ?? null,
      errorMessage: data.errorMessage ?? null,
      clientIp: data.clientIp,
      upstreamIp: data.upstreamIp ?? null,
      upstreamPort: data.upstreamPort ?? null,
      httpVersion: data.httpVersion ?? null,
      tlsVersion: data.tlsVersion ?? null,
      timingDnsMs: data.timing?.dnsMs ?? null,
      timingTcpMs: data.timing?.tcpMs ?? null,
      timingTlsMs: data.timing?.tlsMs ?? null,
      timingTtfbMs: data.timing?.ttfbMs ?? null,
      timingDownloadMs: data.timing?.downloadMs ?? null,
      // 身份沿用原始记录：重放代表"同一设备又发了一次"
      userName: source?.userName ?? null,
      accountKey: source?.accountKey ?? null,
      deviceKey: source?.deviceKey ?? null,
      tokenHash: source?.tokenHash ?? null,
      kind: 'replay',
      note: 'replay',
    });
  }
}
