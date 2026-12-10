import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Session } from '@prisma/client';
import { ApiKeyGuard, Scopes, type ApiKeyRequest } from './api-key.guard';
import { ApiKeyService } from './api-key.service';
import { SessionsService } from '../traffic/sessions.service';
import { TrafficService } from '../traffic/traffic.service';
import { UserPolicyService } from '../user-policy/user-policy.service';
import { RulesService } from '../rules/rules.service';
import { BannedIpService } from '../traffic/banned-ip.service';
import { WafAccessService } from '../traffic/waf-access.service';
import { SiteService } from '../gateway/site.service';
import { PluginService } from '../plugins/plugin.service';
import { VersionService } from '../version/version.service';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { decodeStoredBody } from '../common/body';

/** 会话对外视图：不返回 authToken 原文（调用方只需要知道"有没有绑令牌"） */
function sessionView(row: Session) {
  return {
    id: row.id,
    userName: row.userName,
    accountKey: row.accountKey,
    deviceId: row.deviceId,
    deviceKey: row.deviceKey,
    active: row.active,
    banned: row.banned,
    banReason: row.banReason,
    source: row.source,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
    /** 是否已绑定 Authorization 令牌（v0.11.1 追踪能力） */
    hasAuthToken: !!row.authToken,
    tokenSeenAt: row.tokenSeenAt,
  };
}

/**
 * 机器接口 v1（v0.11.1）。
 *
 * 认证：`Authorization: Bearer npk_…` 或 `X-API-Key: npk_…`
 * 权限：每个接口用 @Scopes 声明，守卫统一校验。
 *
 * 挂载在控制台前缀下（默认 /_console/api/v1），与代理流量天然隔离；
 * 不走 JWT / HMAC，密钥本身就是凭证。
 */
@Controller('api/v1')
@UseGuards(ApiKeyGuard)
export class ApiV1Controller {
  constructor(
    private readonly keys: ApiKeyService,
    private readonly sessions: SessionsService,
    private readonly traffic: TrafficService,
    private readonly policies: UserPolicyService,
    private readonly rules: RulesService,
    private readonly bannedIps: BannedIpService,
    private readonly waf: WafAccessService,
    private readonly sites: SiteService,
    private readonly plugins: PluginService,
    private readonly version: VersionService,
    private readonly appConfig: AppConfigService,
    private readonly prisma: PrismaService,
  ) {}

  /** 自检：返回当前密钥的名称与权限，调用方用来确认配置对不对 */
  @Get('me')
  me(@Req() req: ApiKeyRequest) {
    const key = req.apiKey;
    return {
      ok: true,
      data: {
        name: key?.name ?? null,
        prefix: key?.prefix ?? null,
        scopes: key?.scopes ?? [],
        expiresAt: key?.expiresAt ?? null,
      },
    };
  }

  // ---------------------------------------------------------------- 会话
  @Get('sessions')
  @Scopes('sessions:read')
  async listSessions(@Query('limit') limit?: string, @Query('offset') offset?: string) {
    const size = Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200);
    const skip = Math.max(Number(offset ?? 0) || 0, 0);
    const { items, total } = await this.sessions.list(size, skip);
    return { ok: true, data: { items: items.map(sessionView), total } };
  }

  @Get('sessions/:id')
  @Scopes('sessions:read')
  async getSession(@Param('id') id: string) {
    const row = await this.sessions.get(id);
    return { ok: true, data: sessionView(row) };
  }

  /** 按 Authorization 令牌反查会话：用于外部系统核对"这个 token 是谁" */
  @Get('sessions/by-token/:token')
  @Scopes('sessions:read')
  async sessionByToken(@Param('token') token: string) {
    const row = await this.sessions.findByAuthToken(token);
    return { ok: true, data: row ? sessionView(row) : null };
  }

  @Post('sessions/:id/ban')
  @Scopes('sessions:write')
  async banSession(@Param('id') id: string, @Body() body: { reason?: string }) {
    const row = await this.sessions.ban(id, body?.reason);
    return { ok: true, data: sessionView(row) };
  }

  @Post('sessions/:id/unban')
  @Scopes('sessions:write')
  async unbanSession(@Param('id') id: string) {
    const row = await this.sessions.unban(id);
    return { ok: true, data: sessionView(row) };
  }

  @Post('sessions/:id/revoke')
  @Scopes('sessions:write')
  async revokeSession(@Param('id') id: string) {
    await this.sessions.revoke(id);
    return { ok: true, data: { id, revoked: true } };
  }

  // ---------------------------------------------------------------- 流量
  @Get('traffic')
  @Scopes('traffic:read')
  async listTraffic(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('path') path?: string,
  ) {
    const size = Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200);
    const skip = Math.max(Number(offset ?? 0) || 0, 0);
    const result = await this.traffic.query({
      limit: size,
      offset: skip,
      path: path?.trim() ? path.trim() : undefined,
    } as never);
    return {
      ok: true,
      data: {
        total: result.total,
        items: result.items.map((row) => ({
          id: row.id,
          ts: row.ts,
          method: row.method,
          path: row.path,
          status: row.status,
          durationMs: row.durationMs,
          clientIp: row.clientIp,
          userName: row.userName,
          accountKey: row.accountKey,
          deviceIds: row.deviceIds,
        })),
      },
    };
  }

  // ---------------------------------------------------------------- 用户策略
  @Get('users/:user/policy')
  @Scopes('policy:read')
  async getPolicy(@Param('user') user: string) {
    const view = await this.policies.get(user);
    return { ok: true, data: view };
  }

  @Put('users/:user/policy')
  @Scopes('policy:write')
  async putPolicy(
    @Param('user') user: string,
    @Body() body: { policy?: unknown; policyJson?: unknown; note?: string },
  ) {
    // policy 收对象或 JSON 文本；policyJson 只收文本（ygk-query 等外部系统习惯按文本传）
    const policy = body?.policy ?? body?.policyJson ?? {};
    const view = await this.policies.upsert({
      userName: user,
      policy,
      note: body?.note ?? null,
      updatedBy: 'api',
    });
    return { ok: true, data: view };
  }

  @Delete('users/:user/policy')
  @Scopes('policy:write')
  async deletePolicy(@Param('user') user: string) {
    await this.policies.remove(user);
    return { ok: true, data: { userName: user, deleted: true } };
  }

  // ---------------------------------------------------------------- 统计（v0.11.6）
  @Get('stats')
  @Scopes('stats:read')
  async stats(@Query('range') range?: string) {
    const hours = Math.min(Math.max(Number(range ?? 24) || 24, 1), 720);
    const s = await this.traffic.stats(hours);
    return {
      ok: true,
      data: {
        rangeHours: s.rangeHours,
        total: s.total,
        matched: s.matched,
        errorRate: s.errorRate,
        avgDurationMs: s.avgDurationMs,
        p50: s.p50,
        p95: s.p95,
        p99: s.p99,
        bytesIn: s.bytesIn,
        bytesOut: s.bytesOut,
        bytesTotal: s.bytesTotal,
        statusBuckets: s.statusBuckets,
        hourly: s.hourly,
        topPaths: s.topPaths,
        topRules: s.topRules,
      },
    };
  }

  // ---------------------------------------------------------------- 单条流量与原文
  @Get('traffic/:id')
  @Scopes('traffic:read')
  async trafficDetail(@Param('id') id: string) {
    const row = await this.prisma.trafficLog.findUnique({ where: { id } });
    if (!row) throw new NotFoundException({ status: 404, msg: 'traffic_not_found', data: null });
    // 列表/详情接口不带正文：正文要走 traffic:raw，避免「只读流量」就能看到用户数据
    return {
      ok: true,
      data: {
        id: row.id,
        ts: row.ts,
        method: row.method,
        path: row.path,
        query: row.query,
        status: row.status,
        durationMs: row.durationMs,
        clientIp: row.clientIp,
        clientIpGeo: row.clientIpGeo,
        upstreamUrl: row.upstreamUrl,
        matchedRuleId: row.matchedRuleId,
        hitRuleIds: row.hitRuleIds,
        userName: row.userName,
        accountKey: row.accountKey,
        deviceIds: row.deviceIds,
        crawlerScore: row.crawlerScore,
        crawlerLabel: row.crawlerLabel,
        reqSize: row.reqSize,
        respSize: row.respSize,
        bodyIsBinary: row.bodyIsBinary,
        wafHit: row.wafHit,
        kind: row.kind,
        siteName: row.siteName,
      },
    };
  }

  @Get('traffic/:id/raw')
  @Scopes('traffic:raw')
  async trafficRaw(@Param('id') id: string) {
    const row = await this.prisma.trafficLog.findUnique({ where: { id } });
    if (!row) throw new NotFoundException({ status: 404, msg: 'traffic_not_found', data: null });
    const binary = !!row.bodyIsBinary;
    const decode = (stored: string | null): string | null => {
      if (!stored) return null;
      if (binary) return stored; // 二进制按 base64 原样返回，调用方自行解码
      return decodeStoredBody(stored, false).toString('utf8');
    };
    return {
      ok: true,
      data: {
        id: row.id,
        reqHeaders: row.reqHeaders,
        respHeaders: row.respHeaders,
        reqBody: decode(row.reqBody),
        respBody: decode(row.respBody),
        bodyIsBinary: binary,
      },
    };
  }

  // ---------------------------------------------------------------- 规则（v0.11.6）
  @Get('rules')
  @Scopes('rules:read')
  async listRules() {
    const rows = await this.rules.list();
    return {
      ok: true,
      data: {
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          enabled: r.enabled,
          priority: r.priority,
          action: r.action,
          groupId: r.ruleGroupId,
          method: r.matchMethod,
          path: r.matchPath,
          siteIds: r.scopeSiteIds,
        })),
      },
    };
  }

  @Post('rules/:id/enabled')
  @Scopes('rules:write')
  async toggleRule(@Param('id') id: string, @Body() body: { enabled?: boolean }) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException({ status: 400, msg: 'enabled_must_be_boolean', data: null });
    }
    const row = await this.rules.toggle(id, body.enabled);
    return { ok: true, data: { id: row.id, name: row.name, enabled: row.enabled } };
  }

  // ---------------------------------------------------------------- IP 封禁（v0.11.6）
  @Get('ip-bans')
  @Scopes('ipban:read')
  async listBans() {
    const rows = await this.bannedIps.list();
    return {
      ok: true,
      data: {
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          ip: r.ip,
          reason: r.reason,
          method: r.method,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
        })),
      },
    };
  }

  @Post('ip-bans')
  @Scopes('ipban:write')
  async createBan(@Body() body: { ip?: string; reason?: string; expiresAt?: string; method?: string }) {
    const ip = String(body?.ip ?? '').trim();
    if (!ip) throw new BadRequestException({ status: 400, msg: 'ip_required', data: null });
    let expiresAt: Date | null = null;
    if (body?.expiresAt) {
      const d = new Date(body.expiresAt);
      if (Number.isNaN(d.getTime())) {
        throw new BadRequestException({ status: 400, msg: 'expiresAt_invalid', data: null });
      }
      expiresAt = d;
    }
    const row = await this.bannedIps.ban(ip, body?.reason, expiresAt, undefined, body?.method);
    return { ok: true, data: { id: row.id, ip: row.ip, expiresAt: row.expiresAt, method: row.method } };
  }

  @Delete('ip-bans')
  @Scopes('ipban:write')
  async removeBan(@Query('ip') ip?: string) {
    const key = String(ip ?? '').trim();
    if (!key) throw new BadRequestException({ status: 400, msg: 'ip_required', data: null });
    const deleted = await this.bannedIps.unban(key);
    return { ok: true, data: { ip: key, deleted } };
  }

  // ---------------------------------------------------------------- WAF（v0.11.6）
  @Get('waf/rules')
  @Scopes('waf:read')
  async listWaf() {
    const rows = await this.waf.list();
    return {
      ok: true,
      data: {
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          list: r.list,
          kind: r.kind,
          pattern: r.pattern,
          country: r.country,
          region: r.region,
          method: r.method,
          enabled: r.enabled,
          note: r.note,
        })),
      },
    };
  }

  @Post('waf/rules/:id/enabled')
  @Scopes('waf:write')
  async toggleWaf(@Param('id') id: string, @Body() body: { enabled?: boolean }) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException({ status: 400, msg: 'enabled_must_be_boolean', data: null });
    }
    const row = await this.waf.toggle(id, body.enabled);
    return { ok: true, data: { id: row.id, enabled: row.enabled } };
  }

  // ---------------------------------------------------------------- 站点 / 插件（v0.11.6）
  @Get('sites')
  @Scopes('sites:read')
  async listSites() {
    const rows = await this.sites.listAll();
    return {
      ok: true,
      data: {
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          enabled: r.enabled,
          listenPort: r.listenPort,
          protocols: r.protocols,
          serverNames: r.serverNames,
          target: `${r.targetScheme}://${r.targetHost}:${r.targetPort}${r.targetPath || ''}`,
          tls: r.tls,
        })),
      },
    };
  }

  @Get('plugins')
  @Scopes('plugins:read')
  async listPlugins() {
    const rows = await this.plugins.list();
    return {
      ok: true,
      data: {
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          version: r.version,
          enabled: r.enabled,
          note: r.note,
        })),
      },
    };
  }

  // ---------------------------------------------------------------- 审计 / 配置 / 系统（v0.11.6）
  @Get('audit')
  @Scopes('audit:read')
  async listAudit(@Query('limit') limit?: string) {
    const size = Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200);
    const rows = await this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: size });
    return {
      ok: true,
      data: {
        total: await this.prisma.auditLog.count(),
        items: rows.map((r) => ({
          id: r.id,
          action: r.action,
          target: r.target,
          operator: r.operator,
          detail: r.detail,
          ip: r.sourceIp,
          createdAt: r.createdAt,
        })),
      },
    };
  }

  /** 只给非敏感项：密钥、密码、token 一律不出现在机器接口里 */
  @Get('config')
  @Scopes('config:read')
  async readConfig() {
    const c = await this.appConfig.get();
    return {
      ok: true,
      data: {
        consolePath: c.consolePath,
        consoleEnabled: c.consoleEnabled,
        consolePort: c.consolePort,
        defaultProxy: c.defaultProxy,
        minErrorSamples: c.minErrorSamples,
        bannedDefaultMethod: c.bannedDefaultMethod,
        banScope: c.banScope,
        wafWhitelistMode: c.wafWhitelistMode,
        wafTrustedIps: c.wafTrustedIps,
        maskSensitiveBody: c.maskSensitiveBody,
        maskSensitiveHeaders: c.maskSensitiveHeaders,
        otaBaseUrl: c.otaBaseUrl,
        /** 是否配置了更新源：分享码不回显，只回「有没有」 */
        otaConfigured: Boolean(c.otaBaseUrl),
        crawlerEnabled: (() => {
          try {
            return JSON.parse(c.crawlerConfig || '{}').enabled !== false;
          } catch {
            return true;
          }
        })(),
      },
    };
  }

  @Get('system')
  @Scopes('system:read')
  async systemInfo() {
    return {
      ok: true,
      data: {
        version: this.version.current(),
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        platform: process.platform,
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      },
    };
  }
}
