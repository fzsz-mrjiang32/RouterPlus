import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminSessionService } from '../auth/admin-session.service';
import { RawDownloadTokenService } from './raw-download-token.service';

/**
 * 原文下载双通道守卫（F10.28 / G.19）：
 * 1. `?token=` 一次性下载 token（60s、jti 用后即焚、tid 绑定）→ RawDownloadTokenService 校验；
 * 2. 其余请求走既有 JwtAuthGuard 完整口径（cookie / Bearer + 单点会话校验）。
 * 裸 URL（无凭据无 token）永远 401。
 */
@Injectable()
export class RawAccessGuard implements CanActivate {
  private readonly jwtGuard: JwtAuthGuard;

  constructor(
    private readonly jwt: JwtService,
    private readonly rawToken: RawDownloadTokenService,
    private readonly adminSession: AdminSessionService,
  ) {
    // 复用既有守卫逻辑（cookie/Bearer + sid 会话校验），避免复制第二份鉴权口径
    this.jwtGuard = new JwtAuthGuard(jwt, adminSession);
  }

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const qtoken = req.query?.token;
    if (typeof qtoken === 'string' && qtoken.trim()) {
      return this.rawToken.verify(String(req.params?.id ?? ''), qtoken);
    }
    // 伪装 ExecutionContext 复用 JwtAuthGuard（它只对 http 走 switchToHttp().getRequest()）
    return this.jwtGuard.canActivate({
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext);
  }
}
