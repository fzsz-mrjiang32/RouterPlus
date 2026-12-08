import { Args, Context, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WafAccessService } from '../traffic/waf-access.service';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import {
  WafAccessRuleInput,
  WafAccessRuleModel,
  WafImportResultModel,
} from './types';

type ResolverContext = { req?: Request };

/** WafAccessRule → GraphQL 模型（list/kind 白名单已在 service 校验） */
function toModel(row: Awaited<ReturnType<WafAccessService['list']>>[number]): WafAccessRuleModel {
  return {
    id: row.id,
    list: row.list,
    kind: row.kind,
    pattern: row.pattern ?? '',
    country: row.country ?? '',
    region: row.region ?? '',
    method: row.method,
    note: row.note,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * WAF 访问控制（F10.22）：黑白名单 CRUD / 批量导入 / 受保护 IP 可见入口。
 * 全部操作挂 JwtAuthGuard；写操作写审计（wafAccess.*，F10.13 前端模板同步渲染）。
 */
@Resolver(() => WafAccessRuleModel)
@UseGuards(JwtAuthGuard)
export class WafAccessResolver {
  constructor(
    private readonly waf: WafAccessService,
    private readonly audit: AuditService,
  ) {}

  @Query(() => [WafAccessRuleModel])
  async wafAccessRules(
    @Args('list', { type: () => String, nullable: true }) list?: string,
    @Args('kind', { type: () => String, nullable: true }) kind?: string,
  ): Promise<WafAccessRuleModel[]> {
    const rows = await this.waf.list();
    return rows
      .filter((r) => (list ? r.list === list : true) && (kind ? r.kind === kind : true))
      .map(toModel);
  }

  /** 受保护 IP 可见入口（F10.22 铁律的配套）：活跃管理会话 IP + wafTrustedIps + 本机 */
  @Query(() => [String])
  async wafProtectedIps(): Promise<string[]> {
    return this.waf.protectedIpList();
  }

  @Mutation(() => WafAccessRuleModel)
  async createWafAccessRule(
    @Args('input', { type: () => WafAccessRuleInput }) input: WafAccessRuleInput,
    @Context() ctx?: ResolverContext,
  ): Promise<WafAccessRuleModel> {
    let row;
    try {
      row = await this.waf.create(input);
    } catch (e) {
      throw new BadRequestException(String(e instanceof Error ? e.message : e));
    }
    await this.audit.record({
      action: 'wafAccess.create',
      ...auditMeta(ctx),
      target: row.kind === 'cidr' ? row.pattern : `${row.country}${row.region ? '/' + row.region : ''}`,
      detail: { list: row.list, kind: row.kind, pattern: row.pattern, country: row.country, region: row.region, method: row.method, id: row.id },
    });
    return toModel(row);
  }

  @Mutation(() => WafAccessRuleModel)
  async updateWafAccessRule(
    @Args('id', { type: () => String }) id: string,
    @Args('input', { type: () => WafAccessRuleInput }) input: WafAccessRuleInput,
    @Context() ctx?: ResolverContext,
  ): Promise<WafAccessRuleModel> {
    let row;
    try {
      row = await this.waf.update(id, input);
    } catch (e) {
      throw new BadRequestException(String(e instanceof Error ? e.message : e));
    }
    await this.audit.record({
      action: 'wafAccess.update',
      ...auditMeta(ctx),
      target: row.kind === 'cidr' ? row.pattern : `${row.country}${row.region ? '/' + row.region : ''}`,
      detail: { list: row.list, kind: row.kind, pattern: row.pattern, country: row.country, region: row.region, method: row.method, id: row.id },
    });
    return toModel(row);
  }

  @Mutation(() => WafAccessRuleModel)
  async toggleWafAccessRule(
    @Args('id', { type: () => String }) id: string,
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
    @Context() ctx?: ResolverContext,
  ): Promise<WafAccessRuleModel> {
    const row = await this.waf.toggle(id, enabled);
    await this.audit.record({
      action: 'wafAccess.toggle',
      ...auditMeta(ctx),
      target: row.kind === 'cidr' ? row.pattern : `${row.country}${row.region ? '/' + row.region : ''}`,
      detail: { id: row.id, enabled: row.enabled, list: row.list, kind: row.kind },
    });
    return toModel(row);
  }

  @Mutation(() => Boolean)
  async deleteWafAccessRule(
    @Args('id', { type: () => String }) id: string,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    await this.waf.remove(id);
    await this.audit.record({
      action: 'wafAccess.delete',
      ...auditMeta(ctx),
      target: id,
      detail: { id },
    });
    return true;
  }

  /** 批量导入（每行一条 CIDR/地域项，非法行 skipped 不中断），审计 wafAccess.import */
  @Mutation(() => WafImportResultModel)
  async importWafAccessRules(
    @Args('list', { type: () => String }) list: string,
    @Args('kind', { type: () => String }) kind: string,
    @Args('lines', { type: () => [String] }) lines: string[],
    @Context() ctx?: ResolverContext,
  ): Promise<WafImportResultModel> {
    const normalizedList = list === 'whitelist' ? 'whitelist' : list === 'blacklist' ? 'blacklist' : '';
    const normalizedKind = kind === 'geo' ? 'geo' : kind === 'cidr' ? 'cidr' : '';
    if (!normalizedList || !normalizedKind) {
      throw new BadRequestException('list 只支持 whitelist / blacklist，kind 只支持 cidr / geo');
    }
    const result = await this.waf.importRules(normalizedList, normalizedKind, lines);
    await this.audit.record({
      action: 'wafAccess.import',
      ...auditMeta(ctx),
      detail: { list: normalizedList, kind: normalizedKind, imported: result.imported, skippedCount: result.skipped.length },
    });
    return result;
  }
}
