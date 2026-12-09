import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Session } from '@prisma/client';
import { ApiKeyGuard, Scopes, type ApiKeyRequest } from './api-key.guard';
import { ApiKeyService } from './api-key.service';
import { SessionsService } from '../traffic/sessions.service';
import { TrafficService } from '../traffic/traffic.service';
import { UserPolicyService } from '../user-policy/user-policy.service';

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
}
