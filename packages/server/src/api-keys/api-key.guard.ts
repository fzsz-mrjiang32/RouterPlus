import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ApiKeyService, scopeAllows, type ApiKeyView } from './api-key.service';

const SCOPES_KEY = 'api-key-scopes';

/** 声明接口所需权限：@Scopes('policy:write') */
export const Scopes = (...scopes: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(SCOPES_KEY, scopes);

export interface ApiKeyRequest extends Request {
  apiKey?: ApiKeyView;
}

/** 从 Authorization: Bearer npk_… 或 X-API-Key 取密钥 */
export function extractApiKey(req: Request | undefined): string | null {
  if (!req) return null;
  const header = req.headers?.authorization;
  if (typeof header === 'string' && header.trim()) {
    const bearer = /^Bearer\s+(.+)$/i.exec(header.trim());
    return (bearer ? bearer[1] : header).trim() || null;
  }
  const alt = req.headers?.['x-api-key'];
  if (typeof alt === 'string' && alt.trim()) return alt.trim();
  if (Array.isArray(alt) && alt.length > 0) return alt[0].trim() || null;
  return null;
}

/**
 * 机器凭证守卫（v0.11.1）。
 *
 * 与 JwtAuthGuard 完全独立：API 密钥只用于 /api/v1 下的机器接口，
 * 不进控制台（控制台仍走 JWT + HMAC）。密钥无效 → 401，权限不足 → 403，
 * 两种错误分开报，方便调用方排查是"没带对 key"还是"没给权限"。
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly keys: ApiKeyService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ApiKeyRequest>();
    const raw = extractApiKey(req);
    if (!raw) {
      throw new UnauthorizedException({ status: 401, msg: 'missing_api_key', data: null });
    }
    const key = await this.keys.verify(raw);
    if (!key) {
      throw new UnauthorizedException({ status: 401, msg: 'invalid_api_key', data: null });
    }
    req.apiKey = key;

    const required =
      this.reflector.getAllAndOverride<string[]>(SCOPES_KEY, [context.getHandler(), context.getClass()]) ?? [];
    if (required.length > 0) {
      // v0.11.6：支持 `*` / `traffic:*` 通配，避免为每个动作单独发一把钥匙
      const missing = required.filter((scope) => !scopeAllows(key.scopes, scope));
      if (missing.length > 0) {
        throw new ForbiddenException({
          status: 403,
          msg: `insufficient_scope: ${missing.join(',')}`,
          data: { required, granted: key.scopes },
        });
      }
    }
    return true;
  }
}
