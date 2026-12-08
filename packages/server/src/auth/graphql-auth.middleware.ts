import { Injectable, NestMiddleware } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { NextFunction, Request, Response } from 'express';
import { AdminSessionService } from './admin-session.service';
import { extractToken, type JwtPayload } from './jwt-auth.guard';

/**
 * GraphQL 的 resolver 抛 Unauthorized 时 HTTP 仍是 200，
 * 为满足"未登录调用 /graphql 返回 401"，在中间件层先做一次校验。
 *
 * 这里同时做会话校验（sid 必须存在且未 revoked），与 JwtAuthGuard 保持一致：
 * 旧 token 没有 sid → 401，强制重新登录。
 */
@Injectable()
export class GraphqlAuthMiddleware implements NestMiddleware {
  constructor(
    private readonly jwt: JwtService,
    private readonly adminSession: AdminSessionService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const token = extractToken(req);
    if (!token) {
      res.status(401).json({ status: 401, msg: 'unauthorized' });
      return;
    }

    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(token);
    } catch {
      res.status(401).json({ status: 401, msg: 'unauthorized' });
      return;
    }

    if (!payload.sid) {
      res.status(401).json({ status: 401, msg: 'session_required' });
      return;
    }

    try {
      const active = await this.adminSession.isActive(payload.sid);
      if (!active) {
        res.status(401).json({ status: 401, msg: 'session_revoked' });
        return;
      }
      void this.adminSession.touch(payload.sid);
    } catch {
      res.status(401).json({ status: 401, msg: 'unauthorized' });
      return;
    }

    next();
  }
}
