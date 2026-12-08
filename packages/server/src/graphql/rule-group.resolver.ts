import { Args, Context, ID, Int, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { RuleGroup, UserGroup } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RuleGroupService, type RuleGroupInputLike } from '../rules/rule-group.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { BatchResultModel, RuleGroupInput, RuleGroupModel, UserGroupModel } from './types';
import { PriorityInput } from './rules.resolver';

type ResolverContext = { req?: Request };

@Resolver(() => RuleGroupModel)
@UseGuards(JwtAuthGuard)
export class RuleGroupResolver {
  /** 组统计合计缓存：{at, map: groupId -> {match, exec}}，5s TTL */
  private statsCache: { at: number; map: Map<string, { match: number; exec: number }> } | null = null;
  private static readonly STATS_TTL = 5_000;

  constructor(
    private readonly groups: RuleGroupService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Query(() => [RuleGroupModel])
  async ruleGroups(): Promise<RuleGroup[]> {
    return this.groups.findAll();
  }

  /** 组内规则匹配/执行次数合计（F10.19：resolver 实时求和，不落库）；5s TTL 批量聚合防 N+1 */
  @ResolveField(() => Int, { name: 'matchCountSum' })
  async matchCountSum(@Parent() group: RuleGroupModel): Promise<number> {
    return (await this.statsSums()).get(group.id)?.match ?? 0;
  }

  @ResolveField(() => Int, { name: 'execCountSum' })
  async execCountSum(@Parent() group: RuleGroupModel): Promise<number> {
    return (await this.statsSums()).get(group.id)?.exec ?? 0;
  }

  private async statsSums(): Promise<Map<string, { match: number; exec: number }>> {
    const now = Date.now();
    if (this.statsCache && now - this.statsCache.at < RuleGroupResolver.STATS_TTL) return this.statsCache.map;
    const map = new Map<string, { match: number; exec: number }>();
    try {
      const grouped = await this.prisma.rule.groupBy({
        by: ['ruleGroupId'],
        where: { ruleGroupId: { not: null } },
        _sum: { matchCount: true, execCount: true },
      });
      for (const row of grouped) {
        if (!row.ruleGroupId) continue;
        map.set(row.ruleGroupId, { match: row._sum.matchCount ?? 0, exec: row._sum.execCount ?? 0 });
      }
    } catch {
      // 聚合失败按 0 展示，不打断规则组列表
    }
    this.statsCache = { at: now, map };
    return map;
  }

  @Query(() => [UserGroupModel])
  async userGroups(): Promise<UserGroup[]> {
    return this.groups.findAllUserGroups();
  }

  /** 新建规则组（名称唯一，前端可带描述/颜色/默认参数） */
  @Mutation(() => RuleGroupModel)
  async createRuleGroup(@Args('input', { type: () => RuleGroupInput }) input: RuleGroupInput): Promise<RuleGroup> {
    return this.groups.create(input as RuleGroupInputLike);
  }

  /** 编辑规则组字段 */
  @Mutation(() => RuleGroupModel)
  async updateRuleGroup(
    @Args('id', { type: () => ID }) id: string,
    @Args('input', { type: () => RuleGroupInput }) input: RuleGroupInput,
  ): Promise<RuleGroup> {
    return this.groups.update(id, input as RuleGroupInputLike);
  }

  @Mutation(() => RuleGroupModel)
  async renameRuleGroup(@Args('id', { type: () => ID }) id: string, @Args('name') name: string): Promise<RuleGroup> {
    return this.groups.rename(id, name);
  }

  /**
   * 删除规则组：detach=保留规则但解除分组；cascade=一并删除组内规则。
   * 审计 action 按架构 8.4：ruleGroup.delete。
   */
  @Mutation(() => Boolean)
  async deleteRuleGroup(
    @Args('id', { type: () => ID }) id: string,
    @Args('mode', { type: () => String, nullable: true }) mode?: string | null,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    const strategy = mode === 'cascade' ? 'cascade' : 'detach';
    const ruleCount = await this.groups.countRules(id);
    const ok = await this.groups.delete(id, strategy);
    await this.audit.record({
      action: 'ruleGroup.delete',
      ...auditMeta(ctx),
      target: id,
      detail: { groupId: id, mode: strategy, ruleCount },
    });
    return ok;
  }

  /** 一键启用/禁用组内全部规则；审计 action：ruleGroup.setEnabled */
  @Mutation(() => BatchResultModel)
  async setGroupRulesEnabled(
    @Args('groupId', { type: () => ID }) groupId: string,
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const count = await this.groups.setEnabled(groupId, enabled);
    await this.audit.record({
      action: 'ruleGroup.setEnabled',
      ...auditMeta(ctx),
      target: groupId,
      detail: { groupId, enabled, count },
    });
    return { count };
  }

  /** 规则组拖拽排序（F10.7）；审计 ruleGroup.reorder */
  @Mutation(() => Boolean)
  async reorderRuleGroups(
    @Args('items', { type: () => [PriorityInput] }) items: PriorityInput[],
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    await this.groups.reorder(items);
    await this.audit.record({
      action: 'ruleGroup.reorder',
      ...auditMeta(ctx),
      detail: { count: items.length },
    });
    return true;
  }

  @Mutation(() => UserGroupModel)
  async createUserGroup(@Args('name') name: string): Promise<UserGroup> {
    return this.groups.createUserGroup(name);
  }

  @Mutation(() => UserGroupModel)
  async renameUserGroup(@Args('id', { type: () => ID }) id: string, @Args('name') name: string): Promise<UserGroup> {
    return this.groups.renameUserGroup(id, name);
  }

  @Mutation(() => Boolean)
  async deleteUserGroup(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    return this.groups.deleteUserGroup(id);
  }
}
