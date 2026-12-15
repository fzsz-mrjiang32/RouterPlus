import { Args, Int, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { AuditLog } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { toJsonText } from '../common/json-field';
import { lookupGeo } from '../common/ip-geo';
import { AuditLogModel, AuditLogPageModel } from './types';

async function toAuditModel(row: AuditLog, geoCache: Map<string, string>): Promise<AuditLogModel> {
  let geo = '';
  if (row.sourceIp) {
    const cached = geoCache.get(row.sourceIp);
    if (cached !== undefined) geo = cached;
    else {
      const g = await lookupGeo(row.sourceIp);
      geo = g ? [g.country, g.region, g.city].filter(Boolean).join(' ') : '';
      geoCache.set(row.sourceIp, geo);
    }
  }
  return {
    id: row.id,
    action: row.action,
    target: row.target,
    operator: row.operator,
    sourceIp: row.sourceIp,
    geo,
    detail: toJsonText(row.detail),
    createdAt: row.createdAt,
  };
}

@Resolver()
@UseGuards(JwtAuthGuard)
export class AuditResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => AuditLogPageModel)
  async auditLogs(
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('offset', { type: () => Int, nullable: true }) offset?: number,
  ): Promise<AuditLogPageModel> {
    const take = Math.min(Math.max(limit ?? 50, 1), 200);
    const skip = Math.max(offset ?? 0, 0);
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take, skip }),
      this.prisma.auditLog.count(),
    ]);
    const geoCache = new Map<string, string>();
    return { items: await Promise.all(rows.map((r) => toAuditModel(r, geoCache))), total };
  }
}
