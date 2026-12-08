import { CanActivate, ExecutionContext, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { AdminSessionService } from './admin-session.service';

export const AUTH_COOKIE = 'cc_token';

/** JWT 载荷：sub/role 之外新增 sid（对应 AdminSession.id），用于单会话校验与 HMAC 取密钥 */
export interface JwtPayload {
  sub: string;
  role: string;
  sid?: string;
  iat?: number;
  exp?: number;
}

export function extractToken(req: Request | undefined): string | null {
  if (!req) return null;
  const cookieToken = (req as Request & { cookies?: Record<string, string> }).cookies?.[AUTH_COOKIE];
  if (cookieToken) return cookieToken;
  const header = req.headers?.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

/**
 * REST 与 GraphQL 共用：优先 HttpOnly cookie，其次 Authorization: Bearer。
 *
 * 会话校验：payload.sid 必须存在且对应会话未被 revoked（单点登录）。
 * AdminSessionService 未注入时（单元测试 / 只看签名的精简场景）退化为仅验签，
 * 生产环境由 AuthModule 正常注入，不存在这个分支。
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    @Optional() private readonly adminSession?: AdminSessionService,
  ) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    let req: Request | undefined;
    if (context.getType<'http' | 'graphql'>() === 'graphql') {
      req = GqlExecutionContext.create(context).getContext<{ req: Request }>()?.req;
    } else {
      req = context.switchToHttp().getRequest<Request>();
    }

    const token = extractToken(req);
    if (!token) throw new UnauthorizedException({ status: 401, msg: 'unauthorized' });

    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(token);
    } catch {
      throw new UnauthorizedException({ status: 401, msg: 'unauthorized' });
    }

    (req as Request & { user?: unknown }).user = payload;

    if (!this.adminSession) return true;

    const sid = payload.sid;
    if (!sid) {
      // 旧 token（本次改造前签发）没有 sid，一律 401，强制重新登录
      throw new UnauthorizedException({ status: 401, msg: 'session_required' });
    }
    return this.verifySession(sid);
  }

  private async verifySession(sid: string): Promise<boolean> {
    const session = this.adminSession;
    if (!session) return true;
    const active = await session.isActive(sid);
    if (!active) throw new UnauthorizedException({ status: 401, msg: 'session_revoked' });
    void session.touch(sid);
    return true;
  }
}
