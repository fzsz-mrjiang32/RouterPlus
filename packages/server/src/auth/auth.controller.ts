import { Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { AUTH_COOKIE, JwtAuthGuard } from './jwt-auth.guard';
import { TrafficService } from '../traffic/traffic.service';
import { pickClientIp } from '../common/client-ip';
import { AppConfigService } from '../config/app-config.service';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly traffic: TrafficService,
    private readonly config: AppConfigService,
  ) {}

  /**
   * 登录：返回 { ok, expiresIn, signKey }。
   * signKey 只在这里出现一次，前端存内存（不落 localStorage），
   * 之后每个控制台请求都要用它算 HMAC 头。
   * 同时新建管理会话并顶掉旧会话（单点登录）。
   */
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: { password?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true; expiresIn: number; signKey: string }> {
    const ip = pickClientIp(req) ?? 'unknown';
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
    const started = Date.now();
    let status = 200;
    try {
      const { token, signKey } = await this.auth.login(ip, String(body?.password ?? ''), ua);
      const maxAge = this.auth.ttlSeconds() * 1000;
      // 跟随设置页的 cookieSecure（审计 H-2）：默认 false（App/浏览器可能走 http），
      // 部署在 TLS 之后再到「设置 → 安全」打开即可，无需改 .env、无需重启
      const { cookieSecure } = await this.config.get();
      res.cookie(AUTH_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: cookieSecure,
        maxAge,
        path: '/',
      });
      return { ok: true, expiresIn: this.auth.ttlSeconds(), signKey };
    } catch (e) {
      status = (e as { getStatus?: () => number })?.getStatus?.() ?? 401;
      throw e;
    } finally {
      // 控制台流量不进代理中间件，这里单独落库登录请求（成功+失败都要可见）；
      // 其余控制台请求（graphql/raw/health…）不记录，防止控制台自己滚雪球。
      // 请求/响应体都不落：body 里带明文密码，入库前做脱敏不值得冒险。
      void this.traffic
        .record({
          method: 'POST',
          path: '/auth/login',
          query: null,
          reqHeaders: ua ? { 'user-agent': ua } : {},
          reqBody: null,
          reqContentType: null,
          status,
          respHeaders: {},
          respBody: Buffer.alloc(0),
          respContentType: null,
          durationMs: Date.now() - started,
          matchedRuleId: null,
          upstreamUrl: null,
          note: status === 200 ? 'console_login' : `console_login_failed:${status}`,
          clientIp: ip,
          kind: 'auth',
          siteName: 'console',
        })
        .catch(() => undefined);
    }
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: Request): { ok: true; sid: string | null } {
    const user = (req as Request & { user?: { sid?: string } }).user;
    return { ok: true, sid: user?.sid ?? null };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Res({ passthrough: true }) res: Response): Promise<{ ok: true }> {
    await this.auth.logout();
    res.clearCookie(AUTH_COOKIE, { path: '/' });
    return { ok: true };
  }
}
