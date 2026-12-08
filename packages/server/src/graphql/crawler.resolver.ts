import { Args, Context, ID, Mutation, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { CrawlerPathMark } from '@prisma/client';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CrawlerService } from '../traffic/crawler.service';
import { CrawlerMarkCache } from '../traffic/traffic.service';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { CrawlerPathMarkModel } from './types';

type ResolverContext = { req?: Request };

/** 爬虫路径标记查询/变更入口 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class CrawlerResolver {
  constructor(
    private readonly crawler: CrawlerService,
    private readonly audit: AuditService,
    /** v0.10.3：标记变更后立即失效落库评分用的标记缓存 */
    private readonly markCache: CrawlerMarkCache,
  ) {}

  @Query(() => [CrawlerPathMarkModel])
  async crawlerPathMarks(): Promise<CrawlerPathMark[]> {
    return this.crawler.listMarks();
  }

  /** 手动标记爬虫路径（同 path+matchType 去重，重复返回 CONFLICT） */
  @Mutation(() => CrawlerPathMarkModel)
  async addCrawlerPathMark(
    @Args('path') path: string,
    @Args('matchType') matchType: string,
    @Args('note', { type: () => String, nullable: true }) note?: string | null,
    @Context() ctx?: ResolverContext,
  ): Promise<CrawlerPathMark> {
    const mark = await this.crawler.addMark(path, matchType, note ?? null);
    this.markCache.invalidate();
    await this.audit.record({
      action: 'crawler.addPathMark',
      ...auditMeta(ctx),
      target: mark.id,
      detail: { path: mark.path, matchType: mark.matchType },
    });
    return mark;
  }

  @Mutation(() => Boolean)
  async removeCrawlerPathMark(
    @Args('id', { type: () => ID }) id: string,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    const ok = await this.crawler.removeMark(id);
    this.markCache.invalidate();
    await this.audit.record({
      action: 'crawler.removePathMark',
      ...auditMeta(ctx),
      target: id,
      detail: { removed: ok },
    });
    return ok;
  }

  /** 给单条流量打手动标记；实时评分会在下次查询立即重判 */
  @Mutation(() => Boolean)
  async markTrafficCrawler(
    @Args('id', { type: () => ID }) id: string,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    const ok = await this.crawler.markTraffic(id);
    await this.audit.record({
      action: 'crawler.markTraffic',
      ...auditMeta(ctx),
      target: id,
      detail: { marked: ok },
    });
    return ok;
  }
}
