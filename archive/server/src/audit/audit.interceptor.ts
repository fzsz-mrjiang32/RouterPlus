import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import type { Request } from 'express';
import { Observable, tap } from 'rxjs';
import { AuditService } from './audit.service';
import { pickClientIp } from '../common/client-ip';

/**
 * 只审计控制台 mutation 的白名单动作；query 与代理流量完全不记录。
 *
 * action 前缀匹配（fieldName.startsWith）覆盖批量与单个操作：
 * batch* / ban* / kick* / move* / createRule / updateRule / deleteRule /
 * createSite / updateSite / deleteSite / saveDnsAccount / deleteDnsAccount /
 * toggle* / ota* / revoke* / save*Plugin / delete*
 *
 * F11.1 修复（审计日志批量动作自然语言化）：
 * 1. 之前只按 fieldName 前缀匹配、不区分 query / mutation，导致网关页的
 *    **查询** `bannedIps` 被误记为审计动作，落库 `{"args":{}}`——这就是用户看到的
 *    「bannedIps {"args":{}}」。现在只审计 mutation。
 * 2. `banIps` / `unbanIps` 等 mutation 已由对应 resolver 写入结构化审计
 *    （ip.banBatch，含 ips 明细），拦截器不再重复记录一条空 args。
 */
export const BULK_AUDIT_ACTIONS: readonly string[] = [
  'batch',
  'ban',
  'unban',
  'kick',
  'move',
  'createRule',
  'updateRule',
  'deleteRule',
  'createSite',
  'updateSite',
  'deleteSite',
  'createUserGroup',
  'renameUserGroup',
  'deleteUserGroup',
  'createRuleGroup',
  'renameRuleGroup',
  'deleteRuleGroup',
  'saveDnsAccount',
  'deleteDnsAccount',
  'toggle',
  'ota',
  'revoke',
  'savePluginConfig',
];

/**
 * 已由 resolver 自行记录结构化审计（detail 含 IP / 计数明细）的 mutation 字段名。
 * 拦截器跳过它们，避免同一操作落两条审计（一条自然语言 + 一条 {"args":…}）。
 */
export const RESOLVER_AUDITED_FIELDS: ReadonlySet<string> = new Set([
  'banIps', // ip.banBatch
  'unbanIps', // ip.unbanBatch
  'tagIps', // ip.tagBatch
  'whitelistIps', // ip.whitelistBatch
  'kickSessions', // session.kickBatch
  'banSessionDevices', // session.banDevicesBatch
  'exportSessionsResponses', // session.exportResponsesBatch
  'setGroupRulesEnabled', // ruleGroup.setEnabled
  'deleteRuleGroup', // ruleGroup.delete
  'toggleWafAccessRule', // wafAccess.toggle
]);

/** 判定一个 GraphQL 字段是否应被拦截器记审计（导出为纯函数便于单测锁定 F11.1 行为） */
export function shouldAuditField(fieldName: string, kind: 'query' | 'mutation' | 'subscription'): boolean {
  // query 绝不记录（修复 bannedIps {"args":{}}）
  if (kind !== 'mutation') return false;
  // resolver 已写结构化审计的 mutation 不重复记录
  if (RESOLVER_AUDITED_FIELDS.has(fieldName)) return false;
  return BULK_AUDIT_ACTIONS.some((prefix) => fieldName.startsWith(prefix));
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (String(ctx.getType()) !== 'graphql') return next.handle();

    let fieldName = '';
    let kind: 'query' | 'mutation' | 'subscription' = 'query';
    let req: Request | undefined;
    let args: Record<string, unknown> = {};
    try {
      const gql = GqlExecutionContext.create(ctx);
      const info = gql.getInfo();
      fieldName = String(info?.fieldName ?? '');
      // AST 根节点上的操作类型：query / mutation / subscription
      kind = (info?.operation?.operation ?? 'query') as 'query' | 'mutation' | 'subscription';
      req = (gql.getContext() as { req?: Request } | undefined)?.req;
      args = (gql.getArgs() ?? {}) as Record<string, unknown>;
    } catch {
      return next.handle();
    }
    if (!shouldAuditField(fieldName, kind)) return next.handle();

    const sourceIp = req ? pickClientIp(req) : null;
    const user = (req as (Request & { user?: { sub?: string } }) | undefined)?.user;
    const operator = user?.sub || 'unknown';

    return next.handle().pipe(
      tap(() => {
        void this.audit.record({
          action: fieldName,
          target: typeof args.id === 'string' ? args.id : typeof args.deviceKey === 'string' ? args.deviceKey : null,
          operator,
          sourceIp,
          detail: { args },
        });
      }),
    );
  }
}
