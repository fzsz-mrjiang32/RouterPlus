import type { Request } from 'express';
import { pickClientIp } from './client-ip';

/** GraphQL resolver 的 @Context 最小形状 */
export interface AuditRequestContext {
  req?: Request;
}

export interface AuditMeta {
  operator: string;
  sourceIp: string | null;
}

/**
 * 从 GraphQL/REST 上下文提取审计所需的操作人与来源 IP。
 * 统一收口，避免每个 resolver 各写一份导致 operator 口径不一致。
 */
export function auditMeta(ctx?: AuditRequestContext | null): AuditMeta {
  const req = ctx?.req;
  const user = (req as (Request & { user?: { sub?: string } }) | undefined)?.user;
  return {
    operator: typeof user?.sub === 'string' && user.sub ? user.sub : 'unknown',
    sourceIp: req ? pickClientIp(req) : null,
  };
}
