import { Args, Context, ID, Int, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { TrafficLog } from '@prisma/client';
import { TrafficService, type TrafficFilter } from '../traffic/traffic.service';
import { RuleStatsService } from '../rules/rule-stats.service';
import { CrawlerService, type CrawlerContext, type CrawlerEvaluation } from '../traffic/crawler.service';
import { buildBlockReason } from '../traffic/block-reason';
import { cidrMatch, parseCidr } from '../common/cidr';
import { DeviceIdentityService } from '../traffic/device-identity.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { toJsonText } from '../common/json-field';
import { lookupGeo } from '../common/ip-geo';
import { auditMeta } from '../common/audit-context';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  ClearAllStatsInput,
  ClearAllStatsResultModel,
  ClearResultModel,
  ClearTrafficInput,
  DbSizeInfoModel,
  DeviceIdentityModel,
  DeviceLookupResultModel,
  DeviceUserInput,
  ExportResultModel,
  IdentityMergeResultModel,
  TrafficFilterInput,
  TrafficLogModel,
  TrafficPageModel,
} from './types';
import { RawDownloadTokenService } from '../traffic/raw-download-token.service';
import { DeviceLookupService } from '../traffic/device-lookup.service';
import { IdentityMergeService } from '../traffic/identity-merge.service';
import { DbSizeService } from '../traffic/db-size.service';

type ResolverContext = { req?: Request };

/** GraphQL 入参 → Service 过滤条件：列表与导出共用，保证筛选口径一致（导出以便抽检覆盖默认口径） */
export function toTrafficFilter(f: TrafficFilterInput): TrafficFilter {
  return {
    id: f.id,
    path: f.path,
    method: f.method,
    status: f.status,
    statusPattern: f.statusPattern,
    fuzzyFields: f.fuzzyFields,
    fuzzyText: f.fuzzyText,
    userName: f.userName,
    userNames: f.userNames,
    deviceKey: f.deviceKey,
    deviceKeys: f.deviceKeys,
    deviceId: f.deviceId,
    userId: f.userId,
    hitRuleId: f.hitRuleId,
    kind: f.kind,
    clientIp: f.clientIp,
    siteName: f.siteName,
    // v0.11.7：默认显示所有流量（含被封禁/拦截的 999 记录），不再默认隐藏
    banned: f.banned === 'only' || f.banned === 'all' || f.banned === 'hide' ? f.banned : 'all',
    from: f.from,
    to: f.to,
    limit: f.limit,
    offset: f.offset,
  };
}

export function toTrafficModel(t: TrafficLog): TrafficLogModel {  return {
    id: t.id,
    ts: t.ts,
    method: t.method,
    path: t.path,
    query: t.query,
    reqHeaders: toJsonText(t.reqHeaders),
    reqBody: t.reqBody,
    status: t.status,
    respHeaders: toJsonText(t.respHeaders),
    respBody: t.respBody,
    origReqHeaders: t.origReqHeaders ? toJsonText(t.origReqHeaders) : null,
    origReqBody: t.origReqBody ?? null,
    origRespHeaders: t.origRespHeaders ? toJsonText(t.origRespHeaders) : null,
    origRespBody: t.origRespBody ?? null,
    durationMs: t.durationMs,
    matchedRuleId: t.matchedRuleId,
    matchedRules: t.matchedRules ?? null,
    upstreamUrl: t.upstreamUrl,
    contentType: t.contentType,
    bodyIsBinary: t.bodyIsBinary,
    timingRuleMs: t.timingRuleMs,
    timingUpstreamMs: t.timingUpstreamMs,
    timingBodyMs: t.timingBodyMs,
    reqSize: t.reqSize,
    respSize: t.respSize,
    errorType: t.errorType,
    errorMessage: t.errorMessage,
    clientIp: t.clientIp,
    clientIpGeo: t.clientIpGeo ?? '',
    upstreamIp: t.upstreamIp,
    upstreamPort: t.upstreamPort,
    listenIp: t.listenIp ?? null,
    listenPort: t.listenPort ?? null,
    egressIp: t.egressIp ?? null,
    egressIpGeo: t.egressIpGeo ?? '',
    upstreamIpGeo: t.upstreamIpGeo ?? '',
    httpVersion: t.httpVersion,
    tlsVersion: t.tlsVersion,
    timingDnsMs: t.timingDnsMs,
    timingTcpMs: t.timingTcpMs,
    timingTlsMs: t.timingTlsMs,
    timingTtfbMs: t.timingTtfbMs,
    timingDownloadMs: t.timingDownloadMs,
    reqContentType: t.reqContentType,
    userName: t.userName,
    accountKey: t.accountKey,
    deviceKey: t.deviceKey,
    tokenHash: t.tokenHash,
    kind: t.kind,
    siteId: t.siteId,
    siteName: t.siteName,
    note: t.note,
    deviceIds: t.deviceIds ?? null,
    timingInboundTlsMs: t.timingInboundTlsMs ?? null,
    connectionReused: t.connectionReused ?? null,
    hitRuleIds: t.hitRuleIds ?? null,
    wafHit: t.wafHit ?? null,
    // 以下三项由 @ResolveField 实时覆盖；这里只是满足 GraphQL 非空契约的占位
    crawlerScore: t.crawlerScore ?? 0,
    crawlerLabel: t.crawlerLabel ?? 'low',
    crawlerHits: t.crawlerHits ?? '{}',
    crawlerManualFlag: t.crawlerManualFlag ?? false,
  };
}

/** 手动重试反查的节流窗口（ms）：窗口内重复点击复用上次结果，避免打爆外部接口 */
const RETRY_THROTTLE_MS = 15_000;

@Resolver(() => TrafficLogModel)
@UseGuards(JwtAuthGuard)
export class TrafficResolver {
  /** 规则名缓存：命中规则名在列表/详情里都要展示，短 TTL 缓存避免逐行查库 */
  private readonly ruleNames = new Map<string, string>();
  private ruleNamesAt = 0;
  private static readonly RULE_NAME_TTL = 10_000;
  /** 手动反查重试节流：did → 上次结果（15s 内复用，缓解连点卡顿） */
  private readonly retryRecent = new Map<string, { at: number; result: IdentityMergeResultModel }>();

  constructor(
    private readonly trafficService: TrafficService,
    private readonly prisma: PrismaService,
    private readonly crawler: CrawlerService,
    private readonly audit: AuditService,
    private readonly deviceIdentityService: DeviceIdentityService,
    private readonly rawToken: RawDownloadTokenService,
    private readonly deviceLookup: DeviceLookupService,
    private readonly ruleStats: RuleStatsService,
    private readonly identityMerge: IdentityMergeService,
    private readonly dbSize: DbSizeService,
  ) {}

  /** 命中规则名：按 id 解析，规则已删除时回落为 id 本身 */
  @ResolveField(() => String, { name: 'matchedRuleName', nullable: true })
  async matchedRuleName(@Parent() row: TrafficLogModel): Promise<string | null> {
    if (!row.matchedRuleId) return null;
    const now = Date.now();
    if (now - this.ruleNamesAt > TrafficResolver.RULE_NAME_TTL) {
      this.ruleNames.clear();
      this.ruleNamesAt = now;
    }
    const cached = this.ruleNames.get(row.matchedRuleId);
    if (cached !== undefined) return cached;
    const rule = await this.prisma.rule.findUnique({
      where: { id: row.matchedRuleId },
      select: { name: true },
    });
    const name = rule?.name ?? row.matchedRuleId;
    this.ruleNames.set(row.matchedRuleId, name);
    return name;
  }

  /**
   * 爬虫特征度实时计算：三个 @ResolveField 共用一次评分，
   * 用 WeakMap 按 parent 对象缓存（同一条记录在一条 GraphQL 查询里只算一次）。
   * 六维评分的行为/地理维度需要按页上下文：10s TTL 缓存一次批量预取，不逐行查库。
   */
  private readonly crawlerCache = new WeakMap<TrafficLogModel, CrawlerEvaluation>();
  private crawlerCtxCache: { ctx: CrawlerContext; at: number } | null = null;
  private static readonly CRAWLER_CTX_TTL = 10_000;
  private static readonly BEHAVIOR_WINDOW_MS = 600_000; // 10min

  /** 按页预取行为/地理上下文（一次 groupBy + 一次 distinct，上限可控） */
  private async crawlerContext(): Promise<CrawlerContext> {
    const now = Date.now();
    if (this.crawlerCtxCache && now - this.crawlerCtxCache.at < TrafficResolver.CRAWLER_CTX_TTL) {
      return this.crawlerCtxCache.ctx;
    }
    const ctx: CrawlerContext = { ipStats: new Map(), geoNorm: new Map() };
    try {
      const since = new Date(now - TrafficResolver.BEHAVIOR_WINDOW_MS);
      const rows = await this.prisma.trafficLog.findMany({
        where: { ts: { gte: since }, clientIp: { not: null } },
        select: { clientIp: true, path: true, clientIpGeo: true },
        take: 2000,
        orderBy: { ts: 'desc' },
      });
      const countBy = new Map<string, number>();
      const pathSets = new Map<string, Set<string>>();
      const geoCount = new Map<string, Map<string, number>>();
      for (const row of rows) {
        const ip = String(row.clientIp ?? '').trim();
        if (!ip) continue;
        countBy.set(ip, (countBy.get(ip) ?? 0) + 1);
        let set = pathSets.get(ip);
        if (!set) {
          set = new Set();
          pathSets.set(ip, set);
        }
        set.add(row.path);
        if (row.clientIpGeo) {
          let g = geoCount.get(ip);
          if (!g) {
            g = new Map();
            geoCount.set(ip, g);
          }
          g.set(row.clientIpGeo, (g.get(row.clientIpGeo) ?? 0) + 1);
        }
      }
      for (const [ip, count] of countBy) {
        ctx.ipStats!.set(ip, { count, distinctPaths: pathSets.get(ip)?.size ?? 0 });
      }
      for (const [ip, g] of geoCount) {
        let dominant = '';
        let max = 0;
        for (const [geo, n] of g) {
          if (n > max) {
            max = n;
            dominant = geo;
          }
        }
        ctx.geoNorm!.set(ip, dominant);
      }
    } catch {
      // 上下文预取失败：行为/地理维度按"无数据"处理（信号恒未命中），评分继续
    }
    this.crawlerCtxCache = { ctx, at: now };
    return ctx;
  }

  private async evaluate(row: TrafficLogModel): Promise<CrawlerEvaluation> {
    const cached = this.crawlerCache.get(row);
    if (cached) return cached;
    let ipIsp: string | null = null;
    let ipOrg: string | null = null;
    let ipAsn: string | null = null;
    try {
      // ISP/组织/ASN 来自 ip-geo（24h 缓存 + in-flight 去重）；未透出时 IDC 信号恒未命中
      if (row.clientIp) {
        const geo = await lookupGeo(row.clientIp);
        ipIsp = geo?.isp ?? null;
        ipOrg = geo?.org ?? null;
        ipAsn = geo?.asn ?? null;
      }
    } catch {
      ipIsp = null;
      ipOrg = null;
      ipAsn = null;
    }
    const ctx = await this.crawlerContext();
    const result = await this.crawler.evaluate(
      {
        path: row.path,
        reqHeaders: row.reqHeaders,
        reqBody: row.reqBody,
        respStatus: row.status,
        respBody: row.respBody,
        clientIp: row.clientIp,
        rowGeo: row.clientIpGeo,
        ipIsp,
        ipOrg,
        ipAsn,
      },
      ctx,
    );
    this.crawlerCache.set(row, result);
    return result;
  }

  @ResolveField(() => Int, { name: 'crawlerScore' })
  async crawlerScore(@Parent() row: TrafficLogModel): Promise<number> {
    return (await this.evaluate(row)).score;
  }

  @ResolveField(() => String, { name: 'crawlerLabel' })
  async crawlerLabel(@Parent() row: TrafficLogModel): Promise<string> {
    return (await this.evaluate(row)).label;
  }

  @ResolveField(() => String, { name: 'crawlerHits' })
  async crawlerHits(@Parent() row: TrafficLogModel): Promise<string> {
    return (await this.evaluate(row)).hitsText;
  }

  /**
   * v0.11.7：拦截原因（JSON 文本）。
   *
   * 只有被拦截的行（999 / note=ip_banned|waf_access|device_banned / drop 规则）才会查库，
   * 其余行直接返回 null —— 列表页按需请求这个字段不会拖慢普通流量。
   */
  @ResolveField(() => String, { name: 'blockReason', nullable: true })
  async blockReason(@Parent() row: TrafficLogModel): Promise<string | null> {
    const base = buildBlockReason({
      status: row.status,
      note: row.note,
      wafHit: row.wafHit,
      errorType: row.errorType,
      errorMessage: row.errorMessage,
      matchedRuleId: row.matchedRuleId,
    });
    if (!base) return null;
    const info = { ...base };
    try {
      if (info.source === 'ip_banned' && row.clientIp) {
        const ban = await this.findBan(row.clientIp);
        if (ban) {
          info.reason = ban.reason ?? null;
          info.method = ban.method === 'status403' ? 'status403' : 'drop';
          info.expiresAt = ban.expiresAt ? ban.expiresAt.toISOString() : null;
          info.active = !ban.expiresAt || ban.expiresAt.getTime() > Date.now();
        } else {
          // 封禁记录已被删除/过期：如实标为「已失效」，不编造原因
          info.active = false;
        }
      } else if (info.source === 'device_banned' && row.deviceKey) {
        const device = await this.prisma.bannedDevice.findUnique({
          where: { deviceKey: row.deviceKey },
          select: { reason: true },
        });
        info.reason = device?.reason ?? null;
        info.method = 'drop';
      } else if (info.source === 'rule_drop' && info.ruleId) {
        const rule = await this.prisma.rule.findUnique({ where: { id: info.ruleId }, select: { name: true } });
        info.ruleName = rule?.name ?? null;
        if (!info.reason) info.reason = rule?.name ?? null;
      }
    } catch {
      // 查库失败不影响展示：保留已推导出的结构化原因
    }
    return JSON.stringify(info);
  }

  /** 精确 IP 封禁优先，其次网段（CIDR）封禁；命中返回处置方式与原因 */
  private async findBan(clientIp: string): Promise<{ reason: string | null; method: string; expiresAt: Date | null } | null> {
    const ip = String(clientIp).trim().replace(/^::ffff:/i, '');
    if (!ip) return null;
    const exact = await this.prisma.bannedIp.findUnique({
      where: { ip },
      select: { reason: true, method: true, expiresAt: true },
    });
    if (exact) return exact;
    const cidrs = await this.prisma.bannedIp.findMany({
      where: { ip: { contains: '/' } },
      select: { ip: true, reason: true, method: true, expiresAt: true },
      take: 200,
    });
    for (const row of cidrs) {
      const cidr = parseCidr(row.ip);
      if (cidr && cidrMatch(ip, cidr)) return { reason: row.reason, method: row.method, expiresAt: row.expiresAt };
    }
    return null;
  }

  @Query(() => TrafficPageModel)
  async traffic(@Args('filter', { type: () => TrafficFilterInput, nullable: true }) filter?: TrafficFilterInput): Promise<TrafficPageModel> {
    const f = toTrafficFilter(filter ?? {});
    // userId 三级口径（F10.9）：ID 匹配（DeviceIdentity.users）→ IP 推测 → 回退 userName。
    // 解析失败降级为空结果，不 throw。
    if (f.userId) {
      const match = await this.trafficService.resolveUserIdMatch(f.userId);
      f.userIdMatch = match;
      f.userIdFallback = match.deviceIds.length === 0;
    }
    const { items, total, hasMore, matchMode } = await this.trafficService.query(f);
    return { items: items.map(toTrafficModel), total, hasMore, matchMode };
  }

  /** 单条详情：列表不再带请求/响应体，点开抽屉时按需拉取 */
  @Query(() => TrafficLogModel)
  async trafficDetail(@Args('id', { type: () => ID }) id: string): Promise<TrafficLogModel> {
    return toTrafficModel(await this.trafficService.findById(id));
  }

  /** 设备绑定信息弹层（F10.5/F10.9）：deviceId → IP 列表 + 绑定用户 */
  @Query(() => DeviceIdentityModel, { nullable: true })
  async deviceIdentity(@Args('deviceId', { type: () => String }) deviceId: string) {
    const row = await this.deviceIdentityService.byDeviceId(deviceId);
    if (!row) return null;
    return {
      id: row.deviceId,
      deviceId: row.deviceId,
      firstSeenAt: row.firstSeenAt,
      lastSeenAt: row.lastSeenAt,
      hitCount: row.hitCount,
      ips: toJsonText(row.ips),
      users: toJsonText(row.users),
      lastGeo: row.lastGeo,
    };
  }

  /** 用户筛选下拉选项 */
  @Query(() => [String])
  async trafficUserOptions(@Args('search', { type: () => String, nullable: true }) search?: string): Promise<string[]> {
    return this.trafficService.distinctUsers(search ?? '');
  }

  /** 单点回溯：某条请求前后的同路径历史 */
  @Query(() => TrafficPageModel)
  async trafficNear(
    @Args('id', { type: () => ID }) id: string,
    @Args('radius', { type: () => Int, nullable: true }) radius?: number,
  ): Promise<TrafficPageModel> {
    const { items, index } = await this.trafficService.near(id, radius ?? 15);
    return { items: items.map(toTrafficModel), total: items.length, hasMore: false, anchorIndex: index };
  }

  /** 数据库占用：总大小 + 各表逻辑大小（设置 → 统计饼图） */
  @Query(() => DbSizeInfoModel)
  async databaseSizes() {
    return this.dbSize.info();
  }

  /** 清空前显示影响条数（clear_body 只统计有响应体的记录） */
  @Query(() => Int)
  async countTrafficToClear(@Args('input', { type: () => ClearTrafficInput }) input: ClearTrafficInput): Promise<number> {
    return this.trafficService.countToClear(input);
  }

  /** 两模式清空：delete 物理删 / clear_body 仅清响应体；审计 traffic.clear */
  @Mutation(() => ClearResultModel)
  async clearTrafficResponses(
    @Args('input', { type: () => ClearTrafficInput }) input: ClearTrafficInput,
    @Context() ctx?: ResolverContext,
  ): Promise<ClearResultModel> {
    const result = await this.trafficService.clear(input);
    await this.audit.record({
      action: 'traffic.clear',
      ...auditMeta(ctx),
      detail: {
        mode: result.mode,
        before: input.before ? input.before.toISOString() : null,
        all: input.all === true,
        count: result.count,
      },
    });
    return result;
  }

  /** 清空全部统计数据（quickfix）：运行时表必清，敏感清单/审计/标记按可选开关；审计 stats.clearAll */
  @Mutation(() => ClearAllStatsResultModel)
  async clearAllStats(
    @Args('input', { type: () => ClearAllStatsInput }) input: ClearAllStatsInput,
    @Context() ctx?: ResolverContext,
  ): Promise<ClearAllStatsResultModel> {
    const options = {
      bannedIps: input.bannedIps === true,
      bannedDevices: input.bannedDevices === true,
      auditLogs: input.auditLogs === true,
      crawlerMarks: input.crawlerMarks === true,
    };
    // 先丢弃内存增量（不落库），再清表 + 归零计数，避免 flush 把旧增量写回
    const droppedRules = this.ruleStats.resetAll();
    const detail = await this.trafficService.clearAllStats(options);
    detail.ruleStatsMemoryDropped = droppedRules;
    await this.audit.record({
      action: 'stats.clearAll',
      ...auditMeta(ctx),
      detail: { ...detail, options },
    });
    return { detail: JSON.stringify(detail) };
  }

  /** 按筛选条件导出响应 JSON（敏感头 <redacted> 占位），审计 traffic.exportResponses */
  @Mutation(() => ExportResultModel)
  async exportTrafficResponses(
    @Args('filter', { type: () => TrafficFilterInput }) filter: TrafficFilterInput,
    @Context() ctx?: ResolverContext,
  ): Promise<ExportResultModel> {
    const json = await this.trafficService.exportResponses(toTrafficFilter(filter));
    let count = 0;
    try {
      const parsed = JSON.parse(json) as { count?: number };
      count = typeof parsed.count === 'number' ? parsed.count : 0;
    } catch {
      count = 0;
    }
    await this.audit.record({
      action: 'traffic.exportResponses',
      ...auditMeta(ctx),
      detail: { filter, count },
    });
    return { json };
  }

  /** 原文下载一次性 token（F10.28）：60s / jti 用后即焚 / tid 绑定；挂 JwtAuthGuard + 审计 */
  @Mutation(() => String)
  async createRawDownloadToken(
    @Args('id', { type: () => ID }) id: string,
    @Context() ctx?: ResolverContext,
  ): Promise<string> {
    // 先确认记录存在，避免为不存在的 id 签 token
    await this.trafficService.findById(id);
    const token = this.rawToken.issue(id);
    await this.audit.record({
      action: 'traffic.rawDownloadToken',
      ...auditMeta(ctx),
      target: id,
      detail: { id },
    });
    return token;
  }

  /** 原文查看（F10.28）：前端详情弹窗打开时记录审计（redactObject 不作用 body，仅记 id） */
  @Mutation(() => Boolean)
  async markRawViewed(
    @Args('id', { type: () => ID }) id: string,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    await this.audit.record({
      action: 'traffic.rawView',
      ...auditMeta(ctx),
      target: id,
      detail: { id },
    });
    return true;
  }

  /**
   * deviceId 反查绑定用户（F10.27）：仅 query 类接口查询 + 预览；
   * 失败 ok:false 不 throw；审计 deviceLookup.query。
   */
  @Mutation(() => DeviceLookupResultModel)
  async lookupDeviceUsers(
    @Args('deviceId', { type: () => String }) deviceId: string,
    @Context() ctx?: ResolverContext,
  ): Promise<DeviceLookupResultModel> {
    const result = await this.deviceLookup.lookup(deviceId);
    await this.audit.record({
      action: 'deviceLookup.query',
      ...auditMeta(ctx),
      target: deviceId,
      detail: { deviceId, ok: result.ok, count: result.users.length, message: result.message },
    });
    return result;
  }

  /**
   * v0.9.6：重试 deviceId 反查真人并批量归集历史（后台补录入口）。
   * 仅 query 类接口；失败 ok:false 不 throw；审计复用 deviceLookup.query。
   */
  @Mutation(() => IdentityMergeResultModel)
  async retryDeviceLookup(
    @Args('deviceId', { type: () => String }) deviceId: string,
    @Context() ctx?: ResolverContext,
  ): Promise<IdentityMergeResultModel> {
    // v2.0.0-a14：手动重试节流。此前每次点击都 force 击穿 14 天缓存、重打外部
    // 反查接口（5s 超时），连点/多人查同一设备会明显卡顿。15 秒内重复重试直接
    // 复用上次结果（不再打接口、不再重复审计），超过窗口才真正重查。
    const did = String(deviceId ?? '').trim().toUpperCase();
    const now = Date.now();
    const recent = this.retryRecent.get(did);
    if (recent && now - recent.at < RETRY_THROTTLE_MS) return recent.result;

    const result = await this.identityMerge.resolveAndMerge(deviceId);
    this.retryRecent.set(did, { at: now, result });
    await this.audit.record({
      action: 'deviceLookup.query',
      ...auditMeta(ctx),
      target: result.deviceId,
      detail: {
        deviceId: result.deviceId,
        ok: result.ok,
        matched: result.matched,
        accountKey: result.accountKey,
        message: result.message,
        source: 'auto_retry',
      },
    });
    return result;
  }

  /** 反查预览一键写入 DeviceIdentity.users（合并去重上限 20），审计 device.bindUsers */
  @Mutation(() => DeviceIdentityModel, { nullable: true })
  async bindDeviceIdentityUsers(
    @Args('deviceId', { type: () => String }) deviceId: string,
    @Args('users', { type: () => [DeviceUserInput] }) users: DeviceUserInput[],
    @Context() ctx?: ResolverContext,
  ): Promise<DeviceIdentityModel | null> {
    const result = await this.deviceLookup.bindUsers(
      deviceId,
      users.map((u) => ({
        userName: u.userName ?? null,
        accountKey: u.accountKey ?? null,
        name: u.name ?? null,
        organName: u.organName ?? null,
      })),
    );
    await this.audit.record({
      action: 'device.bindUsers',
      ...auditMeta(ctx),
      target: deviceId,
      detail: { deviceId, ok: result.ok, count: users.length, message: result.message },
    });
    if (!result.ok) return null;
    const row = await this.deviceIdentityService.byDeviceId(deviceId);
    if (!row) return null;
    return {
      id: row.deviceId,
      deviceId: row.deviceId,
      firstSeenAt: row.firstSeenAt,
      lastSeenAt: row.lastSeenAt,
      hitCount: row.hitCount,
      ips: toJsonText(row.ips),
      users: toJsonText(row.users),
      lastGeo: row.lastGeo,
    };
  }

  /**
   * 删除设备身份行（F12.4）：删 DeviceIdentity 行 + 审计 device.delete。
   * 不存在返回 false（审计仍记录 ok:false）；失败上抛由 GraphQL 错误通道处理。
   */
  @Mutation(() => Boolean)
  async deleteDeviceIdentity(
    @Args('deviceId', { type: () => String }) deviceId: string,
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    const ok = await this.deviceIdentityService.remove(deviceId);
    await this.audit.record({
      action: 'device.delete',
      ...auditMeta(ctx),
      target: deviceId,
      detail: { deviceId, ok },
    });
    return ok;
  }
}
