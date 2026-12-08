import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { Session } from '@prisma/client';
import { SessionsService } from '../traffic/sessions.service';
import { BannedService } from '../traffic/banned.service';
import { BannedIpService } from '../traffic/banned-ip.service';
import { IpMetaService, normalizeIps } from '../traffic/ip-meta.service';
import { TrafficService } from '../traffic/traffic.service';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { pickClientIp } from '../common/client-ip';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { BatchResultModel, BannedDeviceModel, ExportResultModel, SessionModel, SessionPageModel } from './types';

type ResolverContext = { req?: Request };

function toSessionModel(s: Session): SessionModel {
  return {
    id: s.id,
    accountKey: s.accountKey,
    userName: s.userName,
    deviceKey: s.deviceKey,
    // 库里本就是掩码 "***"，这里再兜一层，确保任何时候都不会把明文带到前端
    token: s.token ? '***' : null,
    source: s.source,
    lastSeenAt: s.lastSeenAt,
    active: s.active,
    banned: s.banned,
    banReason: s.banReason,
    userGroupId: s.userGroupId ?? null,
    createdAt: s.createdAt,
  };
}

@Resolver(() => SessionModel)
@UseGuards(JwtAuthGuard)
export class SessionsResolver {
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly bannedService: BannedService,
    private readonly bannedIps: BannedIpService,
    private readonly ipMeta: IpMetaService,
    private readonly traffic: TrafficService,
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
  ) {}

  @Query(() => SessionPageModel)
  async sessions(
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('offset', { type: () => Int, nullable: true }) offset?: number,
  ): Promise<SessionPageModel> {
    const { items, total, hasMore } = await this.sessionsService.list(limit ?? 100, offset ?? 0);
    return { items: items.map(toSessionModel), total, hasMore };
  }

  @Query(() => [BannedDeviceModel])
  async bannedDevices(): Promise<BannedDeviceModel[]> {
    const rows = await this.bannedService.list();
    return rows.map((r) => ({ deviceKey: r.deviceKey, reason: r.reason, createdAt: r.createdAt }));
  }

  /**
   * 封禁某条会话：会话行打 banned 标记；若该会话有 deviceKey，
   * 同时写入设备黑名单 —— 之后该设备的请求在代理层直接被 drop。
   */
  @Mutation(() => Boolean)
  async banSession(
    @Args('id', { type: () => ID }) id: string,
    @Args('reason', { type: () => String, nullable: true }) reason?: string,
  ): Promise<boolean> {
    const session = await this.sessionsService.get(id);
    await this.sessionsService.ban(id, reason);
    if (session.deviceKey) await this.bannedService.ban(session.deviceKey, reason);
    return true;
  }

  @Mutation(() => Boolean)
  async unbanSession(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    const session = await this.sessionsService.get(id);
    if (session.deviceKey) await this.bannedService.unban(session.deviceKey);
    else await this.sessionsService.unban(id);
    return true;
  }

  @Mutation(() => Boolean)
  async banDevice(
    @Args('deviceKey', { type: () => String }) deviceKey: string,
    @Args('reason', { type: () => String, nullable: true }) reason?: string,
  ): Promise<boolean> {
    await this.bannedService.ban(deviceKey, reason);
    return true;
  }

  @Mutation(() => Boolean)
  async unbanDevice(@Args('deviceKey', { type: () => String }) deviceKey: string): Promise<boolean> {
    await this.bannedService.unban(deviceKey);
    return true;
  }

  /** 本地 revoke：只把本地 active 置 false，不向厂商发起任何操作 */
  @Mutation(() => Boolean)
  async revokeSession(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    return this.sessionsService.revoke(id);
  }

  @Mutation(() => BatchResultModel)
  async batchBanSessions(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('reason', { type: () => String, nullable: true }) reason?: string,
  ): Promise<BatchResultModel> {
    const rows = await this.sessionsService.findByIds(ids);
    const count = await this.sessionsService.batchBan(ids, reason);
    const devices = rows.map((r) => r.deviceKey).filter((k): k is string => !!k);
    if (devices.length > 0) await this.bannedService.banMany(devices, reason);
    return { count };
  }

  @Mutation(() => BatchResultModel)
  async batchUnbanSessions(@Args('ids', { type: () => [ID] }) ids: string[]): Promise<BatchResultModel> {
    const rows = await this.sessionsService.findByIds(ids);
    const count = await this.sessionsService.batchUnban(ids);
    const devices = rows.map((r) => r.deviceKey).filter((k): k is string => !!k);
    if (devices.length > 0) await this.bannedService.unbanMany(devices);
    return { count };
  }

  @Mutation(() => BatchResultModel)
  async moveSessionsToGroup(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('groupId', { type: () => ID, nullable: true }) groupId?: string | null,
  ): Promise<BatchResultModel> {
    return { count: await this.sessionsService.moveToGroup(ids, groupId ?? null) };
  }

  @Mutation(() => ExportResultModel)
  async exportSessions(@Args('ids', { type: () => [ID] }) ids: string[]): Promise<ExportResultModel> {
    return { json: await this.sessionsService.exportSessions(ids) };
  }

  /**
   * 批量导出所选会话的流量响应（F9.1）：复用 T02 的 exportResponses，
   * 按会话关联的 deviceKey 过滤；被封禁会话的响应也要能导出，故 banned='all'。
   * 没有 deviceKey 的会话（CLI 场景）对应不到流量记录，返回空导出而不会把全库导出。
   */
  @Mutation(() => ExportResultModel)
  async exportSessionsResponses(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Context() ctx?: ResolverContext,
  ): Promise<ExportResultModel> {
    const rows = await this.sessionsService.findByIds(ids);
    const deviceKeys = [...new Set(rows.map((r) => r.deviceKey).filter((k): k is string => !!k))];
    const json =
      deviceKeys.length > 0
        ? await this.traffic.exportResponses({ deviceKeys, banned: 'all', limit: 500 })
        : JSON.stringify(
            { version: 1, exportedAt: new Date().toISOString(), count: 0, items: [] },
            null,
            2,
          );
    await this.audit.record({
      action: 'session.exportResponsesBatch',
      ...auditMeta(ctx),
      detail: { ids, sessions: rows.length, deviceKeys: deviceKeys.length },
    });
    return { json };
  }

  /**
   * 批量封禁会话关联的设备（F9.1，v0.10.0 口径收紧）：
   * - 默认（banScope=user）：只封用户/设备，绝不连带封 IP；
   * - 仅当设置-安全里把 banScope 设为 userAndIp 时，才额外从流量表取关联 IP 封禁。
   * 受保护 IP / 白名单 IP 跳过；返回处理的会话数。
   */
  @Mutation(() => BatchResultModel)
  async banSessionDevices(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('reason', { type: () => String, nullable: true }) reason?: string,
    @Context() ctx?: ResolverContext,
  ): Promise<BatchResultModel> {
    const rows = await this.sessionsService.findByIds(ids);
    const devices = [...new Set(rows.map((r) => r.deviceKey).filter((k): k is string => !!k))];
    const deviceCount = await this.bannedService.banMany(devices, reason);

    // v0.10.0：默认只封用户；只有显式开启 userAndIp 才连带封 IP
    const banScope = (await this.appConfig.get()).banScope;
    let ipCount = 0;
    if (banScope === 'userAndIp') {
      const req = ctx?.req ?? null;
      const protectedIps = await this.bannedIps.protectedIps(req ? pickClientIp(req) : null);
      const ipRows =
        devices.length > 0
          ? await this.prisma.trafficLog.findMany({
              where: { deviceKey: { in: devices }, clientIp: { not: null } },
              distinct: ['clientIp'],
              select: { clientIp: true },
            })
          : [];
      const ips = [
        ...new Set(ipRows.map((r) => normalizeIps([r.clientIp ?? ''])[0]).filter((ip): ip is string => !!ip)),
      ];

      for (const ip of ips) {
        if (protectedIps.includes(ip) || (await this.ipMeta.isWhitelisted(ip))) continue;
        try {
          await this.bannedIps.ban(ip, reason?.trim() || '会话关联设备封禁', null, protectedIps, 'drop');
          ipCount += 1;
        } catch {
          // 单条 IP 失败（如本机保护）不影响其余目标
        }
      }
    }

    await this.audit.record({
      action: 'session.banDevicesBatch',
      ...auditMeta(ctx),
      detail: { ids, sessions: rows.length, devices: deviceCount, ips: ipCount, banScope, reason: reason ?? null },
    });
    return { count: rows.length };
  }
}
