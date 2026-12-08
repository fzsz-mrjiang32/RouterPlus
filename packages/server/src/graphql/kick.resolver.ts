import { Args, Context, ID, Mutation, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { KickService, type KickResult } from '../kick/kick.service';
import { KickResultModel } from './types';

type ResolverContext = { req?: Request };

@Resolver()
@UseGuards(JwtAuthGuard)
export class KickResolver {
  constructor(
    private readonly kick: KickService,
    private readonly audit: AuditService,
  ) {}

  /** 批量踢下线：复用既有 KickService（本地下线或远端凭证校验），速率受限；补审计 */
  @Mutation(() => [KickResultModel])
  async kickSessions(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Context() ctx?: ResolverContext,
  ): Promise<KickResult[]> {
    const results = await this.kick.kickSessions(ids);
    await this.audit.record({
      action: 'session.kickBatch',
      ...auditMeta(ctx),
      detail: { ids, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length },
    });
    return results;
  }
}
