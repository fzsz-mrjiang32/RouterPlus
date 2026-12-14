import { UseGuards } from '@nestjs/common';
import { Args, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CdnService } from './cdn.service';
import { CacheEntryModel, CacheRuleInputModel, CacheRuleModel, CacheStatsModel } from './cdn.types';

/** CDN 管理（控制台侧，需登录） */
@Resolver()
@UseGuards(JwtAuthGuard)
export class CdnResolver {
  constructor(private readonly cdn: CdnService) {}

  @Query(() => [CacheRuleModel])
  cacheRules() {
    return this.cdn.listRules();
  }

  @Mutation(() => [CacheRuleModel])
  async saveCacheRule(@Args('input') input: CacheRuleInputModel) {
    await this.cdn.saveRule(input);
    return this.cdn.listRules();
  }

  @Mutation(() => [CacheRuleModel])
  async deleteCacheRule(@Args('id', { type: () => ID }) id: string) {
    await this.cdn.deleteRule(id);
    return this.cdn.listRules();
  }

  @Query(() => CacheStatsModel)
  cdnStats() {
    return this.cdn.stats();
  }

  @Query(() => [CacheEntryModel])
  cacheEntries(@Args('limit', { type: () => Int, nullable: true }) limit?: number) {
    return this.cdn.listEntries(limit ?? 100);
  }

  /**
   * 手动清除：siteId / url 二选一；都不传=全量。
   * 返回清除条数。
   */
  @Mutation(() => Int)
  purgeCache(
    @Args('siteId', { type: () => String, nullable: true }) siteId?: string | null,
    @Args('url', { type: () => String, nullable: true }) url?: string | null,
  ) {
    if (url && url.trim()) return this.cdn.purgeUrl(url.trim());
    if (siteId && siteId.trim()) return this.cdn.purgeSite(siteId.trim());
    this.cdn.purgeAll();
    return -1; // -1 表示全量清除（条数不精确统计）
  }
}
