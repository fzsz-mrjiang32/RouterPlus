import { Args, Context, Mutation, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { pickClientIp } from '../common/client-ip';
import { AppConfigService } from '../config/app-config.service';
import { BannedIpService } from '../traffic/banned-ip.service';
import { IpMetaService, normalizeIps } from '../traffic/ip-meta.service';
import { BatchResultModel } from './types';

type ResolverContext = { req?: Request };

/**
 * IP 身份页批量管理（F9.2，用户「4 个全要」）。
 *
 * 封禁/解封复用 BannedIpService（含本机保护与内存快照失效）；
 * 标记/白名单落在 IpMeta 一张轻量表，白名单在代理封禁判定中优先放行。
 * 所有写操作都记录审计；批量跳过受保护 IP 与可信 IP，不因单条失败中断整批。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class IpBatchResolver {
  constructor(
    private readonly bannedIps: BannedIpService,
    private readonly ipMeta: IpMetaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
  ) {}

  /** 批量封禁；method 省略时用设置页的默认封禁方式（drop / status403） */
  @Mutation(() => BatchResultModel)
  async banIps(
    @Args('ips', { type: () => [String] }) ips: string[],
    @Args('method', { type: () => String, nullable: true }) method?: string,
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const keys = normalizeIps(ips);
    if (keys.length === 0) return { count: 0 };

    const req = ctx?.req ?? null;
    const protectedIps = await this.bannedIps.protectedIps(req ? pickClientIp(req) : null);
    const m =
      method === 'drop' || method === 'status403' ? method : (await this.appConfig.get()).bannedDefaultMethod;

    let count = 0;
    const skipped: string[] = [];
    for (const ip of keys) {
      // 受保护 IP（控制台访问者/服务端自身）与可信 IP 跳过，避免把自己锁在门外
      if (protectedIps.includes(ip) || (await this.ipMeta.isWhitelisted(ip))) {
        skipped.push(ip);
        continue;
      }
      try {
        await this.bannedIps.ban(ip, '批量封禁', null, protectedIps, m);
        count += 1;
      } catch {
        skipped.push(ip);
      }
    }

    await this.audit.record({
      action: 'ip.banBatch',
      ...auditMeta(ctx),
      detail: { ips: keys, method: m, count, skipped },
    });
    return { count };
  }

  /** 批量解封：删除 BannedIp 记录并让代理快照失效 */
  @Mutation(() => BatchResultModel)
  async unbanIps(
    @Args('ips', { type: () => [String] }) ips: string[],
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const keys = normalizeIps(ips);
    let count = 0;
    for (const ip of keys) {
      if (await this.bannedIps.unban(ip)) count += 1;
    }
    await this.audit.record({
      action: 'ip.unbanBatch',
      ...auditMeta(ctx),
      detail: { ips: keys, count },
    });
    return { count };
  }

  /** 批量标记/备注；tag 传空串即清除标记 */
  @Mutation(() => BatchResultModel)
  async tagIps(
    @Args('ips', { type: () => [String] }) ips: string[],
    @Args('tag', { type: () => String, nullable: true }) tag?: string,
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const keys = normalizeIps(ips);
    const count = await this.ipMeta.tagIps(ips, tag ?? '');
    await this.audit.record({
      action: 'ip.tagBatch',
      ...auditMeta(ctx),
      detail: { ips: keys, tag: tag ?? '', count },
    });
    return { count };
  }

  /** 批量白名单：enabled=true 加入（命中封禁也放行），false 移出 */
  @Mutation(() => BatchResultModel)
  async whitelistIps(
    @Args('ips', { type: () => [String] }) ips: string[],
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const keys = normalizeIps(ips);
    const count = await this.ipMeta.setWhitelist(ips, enabled === true);
    // 白名单变更要立刻反映到代理热路径的封禁快照
    this.bannedIps.invalidate();
    await this.audit.record({
      action: 'ip.whitelistBatch',
      ...auditMeta(ctx),
      detail: { ips: keys, enabled: enabled === true, count },
    });
    return { count };
  }
}
