import { Args, Context, Field, ID, InputType, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, UseGuards } from '@nestjs/common';
import type { Prisma, Rule } from '@prisma/client';
import type { Request } from 'express';
import { RulesService } from '../rules/rules.service';
import { TrafficService, type TrafficFilter } from '../traffic/traffic.service';
import { HostHtmlService } from '../rules/host-html.service';
import { RuleGroupService, mergeRuleDefaults } from '../rules/rule-group.service';
import { RuleStatsService } from '../rules/rule-stats.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { validateCondition } from '../common/rewrite/conditions';
import { validateRewriteScript } from '../common/rewrite/script-sandbox';
import { normalizeRewriteMode } from '../common/rewrite/phases';
import { hasControlChar } from '../common/text-guard';
import { validateExternalTargetUrl } from '../common/ssrf';
import { auditMeta } from '../common/audit-context';
import { AuditService } from '../audit/audit.service';
import { isRuleMatch } from '../common/rule-match';
import {
  BatchResultModel,
  CreateRuleInput,
  ExportResultModel,
  HostHtmlInput,
  RuleDryRunInput,
  RuleDryRunResultModel,
  RuleModel,
  TrafficLogModel,
  UpdateRuleInput,
} from './types';
import { toTrafficModel } from './traffic.resolver';

type ResolverContext = { req?: Request };

/** 二进制响应无法直接当 mockBody，退回一个标准成功信封 */
const DEFAULT_MOCK_BODY = JSON.stringify({ status: 200, msg: 'success', data: null });
/** redirect 只接受这四个状态码，其余落 302 */
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);
/** 条件 DSL 文本上限，防止把库当草稿纸 */
const MAX_CONDITION_TEXT = 8 * 1024;

@InputType()
export class PriorityInput {
  @Field(() => ID) id!: string;
  @Field(() => Int) priority!: number;
}

export function toRuleModel(r: Rule): RuleModel {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    priority: r.priority,
    matchMethod: r.matchMethod,
    matchPath: r.matchPath,
    action: r.action,
    mockStatus: r.mockStatus,
    mockBody: r.mockBody,
    rewritePatch: r.rewritePatch ?? null,
    rewriteJsonPatch: r.rewriteJsonPatch ?? null,
    rewriteReqBody: r.rewriteReqBody ?? null,
    delayMs: r.delayMs,
    note: r.note,
    scopeSiteIds: r.scopeSiteIds ?? null,
    rewriteMode: r.rewriteMode,
    rewriteResHeaders: r.rewriteResHeaders ?? '{}',
    rewriteReqHeaders: r.rewriteReqHeaders ?? '{}',
    rewriteSteps: r.rewriteSteps ?? '[]',
    rewriteVariables: r.rewriteVariables ?? '{}',
    ruleGroupId: r.ruleGroupId ?? null,
    userGroupScope: r.userGroupScope ?? '',
    dropMode: r.dropMode ?? 'silent',
    redirectTo: r.redirectTo ?? null,
    redirectStatus: r.redirectStatus ?? 302,
    overrideStatus: r.overrideStatus ?? null,
    condition: r.condition ?? '',
    responseFile: r.responseFile ?? null,
    responseFileType: r.responseFileType ?? null,
    smartContentType: r.smartContentType ?? true,
    passthroughMode: r.passthroughMode ?? 'inherit',
    passthroughUrl: r.passthroughUrl ?? '',
    passthroughPathMode: r.passthroughPathMode ?? 'prefix',
    passthroughPathPrefix: r.passthroughPathPrefix ?? '',
    matchCount: r.matchCount ?? 0,
    execCount: r.execCount ?? 0,
    lastMatchAt: r.lastMatchAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** dropMode 只允许 silent / reset，其余按 silent */
function normalizeDropMode(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return text === 'reset' ? 'reset' : 'silent';
}

/** passthroughMode 只允许 inherit / url，其余按 inherit */
function normalizePassthroughMode(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return text === 'url' ? 'url' : 'inherit';
}

/** passthroughPathMode 只允许 prefix / custom / fixed，其余按 prefix */
function normalizePassthroughPathMode(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return text === 'custom' || text === 'fixed' ? text : 'prefix';
}

/**
 * 透传字段归一化（F10.17）：mode=url 时校验 passthroughUrl（协议白名单 + 私网拦截，
 * 非法直接 400）；mode=inherit 时 URL 保留原文但模式按 inherit 落库（转发不使用）。
 */
function normalizePassthrough(
  mode: string | null | undefined,
  url: string | null | undefined,
  pathMode: string | null | undefined,
  pathPrefix: string | null | undefined,
): { passthroughMode: string; passthroughUrl: string; passthroughPathMode: string; passthroughPathPrefix: string } {
  const passthroughMode = normalizePassthroughMode(mode);
  let passthroughUrl = '';
  if (passthroughMode === 'url') {
    try {
      passthroughUrl = validateExternalTargetUrl(url);
    } catch (e) {
      throw new BadRequestException({ status: 400, msg: String(e instanceof Error ? e.message : e), data: null });
    }
    if (!passthroughUrl) {
      throw new BadRequestException({ status: 400, msg: 'url 模式必须填写透传 URL', data: null });
    }
  }
  return {
    passthroughMode,
    passthroughUrl,
    passthroughPathMode: normalizePassthroughPathMode(pathMode),
    passthroughPathPrefix: typeof pathPrefix === 'string' ? pathPrefix.trim().slice(0, 500) : '',
  };
}

/** redirectStatus 只允许 301/302/307/308，其余落 302 */
function normalizeRedirectStatus(raw: number | null | undefined): number {
  const n = Number(raw);
  return REDIRECT_STATUSES.has(n) ? n : 302;
}

/**
 * 条件 DSL 落库前的归一化：空 → ''；非法 JSON / 超限 / 白名单不通过 → 400。
 * 这里是唯一"拒绝坏条件"的地方，运行期一律 fail-open。
 */
function normalizeCondition(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (text.length > MAX_CONDITION_TEXT) {
    throw new BadRequestException({ status: 400, msg: 'condition 过长', data: null });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BadRequestException({ status: 400, msg: 'condition 不是合法 JSON', data: null });
  }
  const checked = validateCondition(parsed);
  if (!checked.ok) {
    throw new BadRequestException({ status: 400, msg: `condition 非法: ${checked.error}`, data: null });
  }
  return JSON.stringify(parsed);
}

/** 响应文件名（只存服务端生成的 cuid.ext，非法形状直接置空） */
function normalizeAssetName(raw: string | null | undefined): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  return /^[a-z0-9]{20,40}\.[a-z0-9]{1,8}$/i.test(text) ? text : null;
}

/** 响应文件 content-type：只做粗略合法性检查（不含控制字符、长度可控） */
function normalizeContentType(raw: string | null | undefined): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  if (text.length > 128 || hasControlChar(text)) return null;
  return text;
}

/** 校验并返回 JSON 文本（SQLite 无 Json 类型，统一以 TEXT 落库）。导出仅供单测 */
export function parsePatch(text: string | null | undefined): string | undefined {
  if (!text || text.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // 历史 bug：裸 SyntaxError 直接抛给前端，用户填 HTML 只看到一串英文报错。
    // 这里给出明确指引：该字段是 JSON 合并补丁，任意文本请用 mock 响应体 / 响应文件。
    throw new BadRequestException({
      status: 400,
      msg: 'rewritePatch（响应体替换）必须是 JSON 合并补丁对象。要返回 HTML / XML / 任意文本，请改用「Mock 响应体」（mock 动作）或「响应文件」。',
      data: null,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BadRequestException({
      status: 400,
      msg: 'rewritePatch（响应体替换）必须是 JSON 合并补丁对象。要返回 HTML / XML / 任意文本，请改用「Mock 响应体」（mock 动作）或「响应文件」。',
      data: null,
    });
  }
  return JSON.stringify(parsed);
}

/** 方法字段：逗号分隔多值、去空格转大写；空值回退 '*' */
function normalizeMethod(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '*';
  return text
    .split(',')
    .map((m) => m.trim().toUpperCase())
    .filter(Boolean)
    .join(',') || '*';
}

/** 归一化 JSON 对象字段；空值用 fallback，非法 JSON 直接拒绝 */
function normalizeJsonObject(text: string | null | undefined, field: string, fallback: string): string {
  if (text === undefined || text === null || text.trim() === '') return fallback;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException({ status: 400, msg: `${field} 必须是 JSON 对象`, data: null });
    }
    return JSON.stringify(parsed);
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException({ status: 400, msg: `${field} 不是合法 JSON`, data: null });
  }
}

/** 归一化 JSON 数组字段（rewriteSteps）；空值用 '[]'；脚本步骤保存时试编译 */
function normalizeJsonArray(text: string | null | undefined, field: string): string {
  if (text === undefined || text === null || text.trim() === '') return '[]';
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) {
      throw new BadRequestException({ status: 400, msg: `${field} 必须是 JSON 数组`, data: null });
    }
    const steps = parsed.slice(0, 20) as Array<Record<string, unknown>>;
    // 脚本步骤：保存时语法校验，语法错误直接 400（运行期不会再因坏脚本浪费一次转发）
    for (const step of steps) {
      if (step && step.op === 'script' && typeof step.code === 'string') {
        const err = validateRewriteScript(step.code);
        if (err) throw new BadRequestException({ status: 400, msg: `改写脚本错误: ${err}`, data: null });
      }
    }
    return JSON.stringify(steps);
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException({ status: 400, msg: `${field} 不是合法 JSON`, data: null });
  }
}

/** 归一化 rewriteMode：未知值落到 AUTO */
function normalizeMode(raw: string | null | undefined): string {
  return normalizeRewriteMode(raw);
}

@Resolver(() => RuleModel)
@UseGuards(JwtAuthGuard)
export class RulesResolver {
  constructor(
    private readonly rulesService: RulesService,
    private readonly trafficService: TrafficService,
    private readonly hostHtml: HostHtmlService,
    private readonly groups: RuleGroupService,
    private readonly audit: AuditService,
    private readonly ruleStats: RuleStatsService,
  ) {}

  @Query(() => [RuleModel])
  async rules(): Promise<RuleModel[]> {
    return (await this.rulesService.list()).map(toRuleModel);
  }

  /**
   * 规则过滤前置 dry-run（F10.6）：对最近流量样本跑现有匹配引擎，
   * 返回命中数 + 命中规则 id + 样本列表。不改转发、不动启用状态、不挂计数。
   */
  @Query(() => RuleDryRunResultModel)
  async ruleDryRun(@Args('input', { type: () => RuleDryRunInput }) input: RuleDryRunInput): Promise<RuleDryRunResultModel> {
    const windowHours = Math.min(Math.max(Math.trunc(input.windowHours ?? 24), 1), 24 * 30);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 200), 1), 500);
    const from = new Date(Date.now() - windowHours * 3600_000);
    const filter: TrafficFilter = { from, limit, offset: 0 };
    if (input.path && input.path.trim()) filter.path = input.path.trim();
    if (input.clientIp && input.clientIp.trim()) {
      filter.fuzzyFields = ['sourceIp'];
      filter.fuzzyText = input.clientIp.trim();
    }
    if (input.userName && input.userName.trim()) filter.userName = input.userName.trim();
    if (input.deviceId && input.deviceId.trim()) filter.deviceId = input.deviceId.trim();

    const { items } = await this.trafficService.query(filter);
    const enabledRules = (await this.rulesService.list()).filter((r) => r.enabled);
    const matchedIds = new Set<string>();
    let matchedCount = 0;
    const samples: TrafficLogModel[] = [];
    for (const row of items) {
      // dry-run 只复用匹配引擎（地址 + 方法），不触碰转发链路与规则启停
      const hits = enabledRules.filter((r) => isRuleMatch(r, row.method, row.path));
      if (hits.length === 0) continue;
      matchedCount += 1;
      for (const hit of hits) matchedIds.add(hit.id);
      if (samples.length < limit) samples.push(toTrafficModel(row));
    }
    return { total: items.length, matchedCount, matchedIds: [...matchedIds], samples };
  }

  @Mutation(() => RuleModel)
  async createRule(@Args('input', { type: () => CreateRuleInput }) input: CreateRuleInput): Promise<RuleModel> {
    // 后端兜底：选中规则组时，前端未显式提供的 A 组 8 项字段用组 defaultParams 填充；
    // 前端选组时也会读 defaultParams 预填表单，两者口径一致（架构 9.1）。
    const groupId = input.ruleGroupId ?? null;
    const defaults = groupId ? await this.groups.defaultsFor(groupId) : '{}';
    const merged = mergeRuleDefaults(defaults, input as unknown as Record<string, unknown>);
    // priority 未指定时按组内最大值 +10，保持组内排序
    const priorityDefault = groupId ? await this.groups.nextPriority(groupId) : 100;

    const rule = await this.rulesService.create({
      name: input.name,
      enabled: (merged.enabled as boolean | undefined) ?? true,
      priority: (merged.priority as number | undefined) ?? priorityDefault,
      matchMethod: normalizeMethod(merged.matchMethod as string | undefined),
      matchPath: input.matchPath,
      action: (merged.action as string | undefined) || input.action,
      mockStatus: (merged.mockStatus as number | undefined) ?? null,
      mockBody: input.mockBody ?? null,
      rewritePatch: parsePatch(input.rewritePatch),
      rewriteJsonPatch: input.rewriteJsonPatch ?? null,
      rewriteReqBody: input.rewriteReqBody ?? null,
      delayMs: (merged.delayMs as number | undefined) ?? null,
      note: input.note ?? null,
      scopeSiteIds: (merged.scopeSiteIds as string | undefined) ?? '[]',
      rewriteMode: normalizeMode(input.rewriteMode ?? 'AUTO'),
      rewriteResHeaders: normalizeJsonObject(input.rewriteResHeaders, 'rewriteResHeaders', '{}'),
      rewriteReqHeaders: normalizeJsonObject(input.rewriteReqHeaders, 'rewriteReqHeaders', '{}'),
      rewriteSteps: normalizeJsonArray(input.rewriteSteps, 'rewriteSteps'),
      rewriteVariables: normalizeJsonObject(input.rewriteVariables, 'rewriteVariables', '{}'),
      ruleGroupId: groupId,
      userGroupScope: (merged.userGroupScope as string | undefined) ?? '',
      dropMode: normalizeDropMode(input.dropMode),
      redirectTo: input.redirectTo ?? null,
      redirectStatus: normalizeRedirectStatus(input.redirectStatus),
      overrideStatus: input.overrideStatus ?? null,
      condition: normalizeCondition(input.condition),
      responseFile: normalizeAssetName(input.responseFile),
      responseFileType: normalizeContentType(input.responseFileType),
      smartContentType: input.smartContentType ?? true,
      ...normalizePassthrough(input.passthroughMode, input.passthroughUrl, input.passthroughPathMode, input.passthroughPathPrefix),
    } as Prisma.RuleCreateInput);
    return toRuleModel(rule);
  }

  /**
   * 一键托管 HTML：上传 → 建/取"HTML托管"组 → 建路径规则 → 审计。
   * 同路径重复且 overwrite=false 时返回 CONFLICT，前端确认后带 overwrite=true 重试。
   */
  @Mutation(() => RuleModel)
  async createHtmlHostRule(
    @Args('input', { type: () => HostHtmlInput }) input: HostHtmlInput,
    @Context() ctx?: ResolverContext,
  ): Promise<RuleModel> {
    const rule = await this.hostHtml.host(input, auditMeta(ctx));
    return toRuleModel(rule);
  }

  @Mutation(() => RuleModel)
  async updateRule(@Args('input', { type: () => UpdateRuleInput }) input: UpdateRuleInput): Promise<RuleModel> {
    const data: Prisma.RuleUpdateInput = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.priority !== undefined) data.priority = input.priority;
    if (input.matchMethod !== undefined) data.matchMethod = normalizeMethod(input.matchMethod);
    if (input.matchPath !== undefined) data.matchPath = input.matchPath;
    if (input.action !== undefined) data.action = input.action;
    if (input.mockStatus !== undefined) data.mockStatus = input.mockStatus;
    if (input.mockBody !== undefined) data.mockBody = input.mockBody;
    if (input.rewritePatch !== undefined) {
      data.rewritePatch = parsePatch(input.rewritePatch) ?? '{}';
    }
    if (input.rewriteJsonPatch !== undefined) data.rewriteJsonPatch = input.rewriteJsonPatch ?? null;
    if (input.rewriteReqBody !== undefined) data.rewriteReqBody = input.rewriteReqBody ?? null;
    if (input.delayMs !== undefined) data.delayMs = input.delayMs;
    if (input.note !== undefined) data.note = input.note;
    if (input.scopeSiteIds !== undefined) data.scopeSiteIds = input.scopeSiteIds;
    if (input.rewriteMode !== undefined) data.rewriteMode = normalizeMode(input.rewriteMode);
    if (input.rewriteResHeaders !== undefined) {
      data.rewriteResHeaders = normalizeJsonObject(input.rewriteResHeaders, 'rewriteResHeaders', '{}');
    }
    if (input.rewriteReqHeaders !== undefined) {
      data.rewriteReqHeaders = normalizeJsonObject(input.rewriteReqHeaders, 'rewriteReqHeaders', '{}');
    }
    if (input.rewriteSteps !== undefined) data.rewriteSteps = normalizeJsonArray(input.rewriteSteps, 'rewriteSteps');
    if (input.rewriteVariables !== undefined) {
      data.rewriteVariables = normalizeJsonObject(input.rewriteVariables, 'rewriteVariables', '{}');
    }
    if (input.ruleGroupId !== undefined) data.ruleGroupId = input.ruleGroupId;
    if (input.userGroupScope !== undefined) data.userGroupScope = input.userGroupScope;
    if (input.dropMode !== undefined) data.dropMode = normalizeDropMode(input.dropMode);
    if (input.redirectTo !== undefined) data.redirectTo = input.redirectTo ?? null;
    if (input.redirectStatus !== undefined) data.redirectStatus = normalizeRedirectStatus(input.redirectStatus);
    if (input.overrideStatus !== undefined) data.overrideStatus = input.overrideStatus ?? null;
    if (input.condition !== undefined) data.condition = normalizeCondition(input.condition);
    if (input.responseFile !== undefined) data.responseFile = normalizeAssetName(input.responseFile);
    if (input.responseFileType !== undefined) data.responseFileType = normalizeContentType(input.responseFileType);
    if (input.smartContentType !== undefined) data.smartContentType = input.smartContentType ?? true;
    if (
      input.passthroughMode !== undefined ||
      input.passthroughUrl !== undefined ||
      input.passthroughPathMode !== undefined ||
      input.passthroughPathPrefix !== undefined
    ) {
      // 更新时未提供的透传子字段沿用库里现值（避免"只改 URL 把模式刷回 inherit"）
      const current = await this.rulesService.findById(input.id);
      Object.assign(
        data,
        normalizePassthrough(
          input.passthroughMode ?? current?.passthroughMode,
          input.passthroughUrl ?? current?.passthroughUrl,
          input.passthroughPathMode ?? current?.passthroughPathMode,
          input.passthroughPathPrefix ?? current?.passthroughPathPrefix,
        ),
      );
    }
    const rule = await this.rulesService.update(input.id, data);
    return toRuleModel(rule);
  }

  @Mutation(() => BatchResultModel)
  async batchToggleRules(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
  ): Promise<BatchResultModel> {
    return { count: await this.rulesService.batchToggle(ids, enabled) };
  }

  @Mutation(() => BatchResultModel)
  async batchDeleteRules(@Args('ids', { type: () => [ID] }) ids: string[]): Promise<BatchResultModel> {
    return { count: await this.rulesService.batchDelete(ids) };
  }

  @Mutation(() => BatchResultModel)
  async batchSetPriority(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('start', { type: () => Int }) start: number,
    @Args('step', { type: () => Int }) step: number,
  ): Promise<BatchResultModel> {
    return { count: await this.rulesService.batchSetPriority(ids, start, step) };
  }

  @Mutation(() => BatchResultModel)
  async moveRulesToGroup(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('groupId', { type: () => ID, nullable: true }) groupId?: string | null,
  ): Promise<BatchResultModel> {
    return { count: await this.rulesService.moveToGroup(ids, groupId ?? null) };
  }

  @Mutation(() => BatchResultModel)
  async setRulesUserGroupScope(
    @Args('ids', { type: () => [ID] }) ids: string[],
    @Args('scope', { type: () => String }) scope: string,
  ): Promise<BatchResultModel> {
    return { count: await this.rulesService.setUserGroupScope(ids, scope) };
  }

  @Mutation(() => ExportResultModel)
  async exportRules(@Args('ids', { type: () => [ID] }) ids: string[]): Promise<ExportResultModel> {
    return { json: await this.rulesService.exportRules(ids) };
  }

  @Mutation(() => Boolean)
  async deleteRule(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    return this.rulesService.remove(id);
  }

  @Mutation(() => RuleModel)
  async toggleRule(
    @Args('id', { type: () => ID }) id: string,
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
  ): Promise<RuleModel> {
    return toRuleModel(await this.rulesService.toggle(id, enabled));
  }

  /** 前端拖拽排序后批量写回 priority；审计 rule.reorder（F10.7/F10.13） */
  @Mutation(() => Boolean)
  async reorderRules(
    @Args('items', { type: () => [PriorityInput] }) items: PriorityInput[],
    @Context() ctx?: ResolverContext,
  ): Promise<boolean> {
    await this.rulesService.reorder(items);
    await this.audit.record({
      action: 'rule.reorder',
      ...auditMeta(ctx),
      detail: { count: items.length },
    });
    return true;
  }

  /**
   * 一键从流量生成规则（默认 disabled，前端引导用户确认后再启用）。
   * - mock   ：把该条响应当成 mock 回包（二进制则用标准成功信封）
   * - rewrite：生成 JSON patch 骨架 '{}'，等用户填点路径
   */
  @Mutation(() => RuleModel)
  async createRuleFromTraffic(
    @Args('id', { type: () => ID }) id: string,
    @Args('action', { type: () => String }) action: string,
  ): Promise<RuleModel> {
    const act = String(action ?? '').toLowerCase();
    if (act !== 'mock' && act !== 'rewrite') {
      throw new BadRequestException({ status: 400, msg: 'action 只支持 mock / rewrite', data: null });
    }

    const log = await this.trafficService.findById(id);
    const path = log.path;
    const note = `由流量 ${log.id}（${log.method} /${path}）一键生成`;

    if (act === 'mock') {
      const mockBody = log.bodyIsBinary || !log.respBody ? DEFAULT_MOCK_BODY : log.respBody;
      const rule = await this.rulesService.create({
        name: `Mock ${path}`,
        enabled: false,
        priority: 100,
        matchMethod: log.method,
        matchPath: path,
        action: 'mock',
        mockStatus: log.status,
        mockBody,
        note,
      });
      return toRuleModel(rule);
    }

    const rule = await this.rulesService.create({
      name: `Rewrite ${path}`,
      enabled: false,
      priority: 100,
      matchMethod: log.method,
      matchPath: path,
      action: 'rewrite',
      rewriteJsonPatch: '{}',
      note,
    });
    return toRuleModel(rule);
  }
}
