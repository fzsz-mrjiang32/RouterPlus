import { Args, ID, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, Logger, UseGuards } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RulesService } from '../rules/rules.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { applyJsonPatch } from '../common/json-patch';
import { runRewriteSteps } from '../common/rewrite/steps';
import { getByPath } from '../common/rewrite/variables';
import type { RewriteContext, RewriteStep, RewriteWorkspace } from '../common/rewrite/types';
import { JsonSampleModel, JsonStepInput, RewritePreviewModel, StepPreviewModel } from './types';

/**
 * 改写工具接口（R：给控制台"按样例生成改写步骤"用）。
 *
 * 三个原则：
 * - 只读流量、只算不猜：样例全部来自真实命中流量，绝不虚构；
 * - 生成的是合法 RewriteStep JSON，可原样贴进 rewriteSteps；
 * - preview 复用 runRewriteSteps，保证"预览结果 == 实际生效结果"。
 */

/** 样例截断上限 64KB（与前端编辑框一致） */
const MAX_SAMPLE_BYTES = 64 * 1024;
/** rewriteSteps 上限，与 steps.ts / rules.resolver 保持一致 */
const MAX_STEPS = 20;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 按字节截断，避免样例过大撑爆 GraphQL 响应 */
function clampSample(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  if (text.length <= MAX_SAMPLE_BYTES) return text;
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= MAX_SAMPLE_BYTES) return text;
  return buf.subarray(0, MAX_SAMPLE_BYTES).toString('utf8');
}

/** 校验 rewriteSteps 文本为合法数组并取出合法步骤 */
function parseSteps(raw: string | null | undefined): RewriteStep[] {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (s): s is RewriteStep => !!s && typeof s === 'object' && typeof (s as { op?: unknown }).op === 'string',
  );
}

/** 类型保持：把用户输入的字符串按样例的同位置值类型还原 */
function castLike(sampleValue: unknown, input: string): unknown {
  if (typeof sampleValue === 'number') {
    const n = Number(input);
    return Number.isFinite(n) ? n : sampleValue;
  }
  if (typeof sampleValue === 'boolean') {
    if (input === 'true') return true;
    if (input === 'false') return false;
    return sampleValue;
  }
  if (sampleValue === null) return null;
  return input;
}

@Resolver()
@UseGuards(JwtAuthGuard)
export class RewriteToolResolver {
  private readonly logger = new Logger(RewriteToolResolver.name);

  constructor(
    private readonly rules: RulesService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * 取该规则最近一次命中的 JSON 响应作为样例。
   * 找不到 / 不是 JSON 一律 ok:false，前端据此提示"先发一次请求"。
   */
  @Query(() => JsonSampleModel)
  async ruleJsonSample(
    @Args('ruleId', { type: () => ID }) ruleId: string,
    @Args('pathContains', { type: () => String, nullable: true }) pathContains?: string,
  ): Promise<JsonSampleModel> {
    const where: Prisma.TrafficLogWhereInput = {
      matchedRuleId: ruleId,
      bodyIsBinary: false,
      respBody: { not: null },
      contentType: { contains: 'json' },
    };
    const pathText = typeof pathContains === 'string' ? pathContains.trim() : '';
    if (pathText) where.path = { contains: pathText };

    const rows = await this.prisma.trafficLog.findMany({
      where,
      orderBy: { ts: 'desc' },
      take: 1,
      select: { id: true, ts: true, respBody: true, contentType: true },
    });
    const row = rows[0];
    if (!row || !row.respBody) return { ok: false };

    const body = clampSample(row.respBody);
    try {
      JSON.parse(body);
    } catch {
      this.logger.warn(`流量 ${row.id} 的响应体不是合法 JSON，样例不可用`);
      return { ok: false, contentType: row.contentType, capturedAt: row.ts, trafficId: row.id };
    }
    return { ok: true, body, contentType: row.contentType, capturedAt: row.ts, trafficId: row.id };
  }

  /**
   * 纯计算：按样例 + 点路径生成一条 jsonPath 改写步骤。
   * valueMode=type-preserve 时按样例原类型转换（数字仍是数字，布尔仍是布尔）。
   */
  @Mutation(() => StepPreviewModel)
  async generateRewriteStep(@Args('input', { type: () => JsonStepInput }) input: JsonStepInput): Promise<StepPreviewModel> {
    const sampleText = typeof input.jsonSample === 'string' ? input.jsonSample : '';
    let sample: unknown;
    try {
      sample = JSON.parse(sampleText) as unknown;
    } catch {
      return { ok: false, error: 'jsonSample 不是合法 JSON' };
    }
    const fieldPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!fieldPath) return { ok: false, error: 'path 不能为空' };
    if (fieldPath.split('.').some((seg) => FORBIDDEN_SEGMENTS.has(seg.toLowerCase()))) {
      return { ok: false, error: 'path 含非法片段' };
    }

    const mode = (input.valueMode ?? 'literal').toLowerCase();
    const current = getByPath(sample, fieldPath);
    const literal = input.value ?? '';
    const value = mode === 'type-preserve' ? castLike(current, literal) : literal;

    const step: RewriteStep = { op: 'jsonPath', path: fieldPath, value };
    const stepText = JSON.stringify(step);
    let patched: string | null = null;
    try {
      const out = applyJsonPatch(Buffer.from(sampleText, 'utf8'), { [fieldPath]: value });
      patched = out ? out.toString('utf8') : null;
    } catch (e) {
      this.logger.warn(`生成改写步骤时试算失败: ${String(e)}`);
    }
    return { ok: true, step: stepText, patched };
  }

  /**
   * 把一条步骤写进规则的 rewriteSteps。
   * mode='replace' 整组替换，其余为追加；rewriteMode 不是 STEPS 时自动提升为 STEPS。
   */
  @Mutation(() => Boolean)
  async appendRewriteStep(
    @Args('ruleId', { type: () => ID }) ruleId: string,
    @Args('step', { type: () => String }) step: string,
    @Args('mode', { type: () => String, nullable: true, defaultValue: 'append' }) mode?: string,
  ): Promise<boolean> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(step) as unknown;
    } catch {
      throw new BadRequestException({ status: 400, msg: 'step 不是合法 JSON', data: null });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException({ status: 400, msg: 'step 必须是 JSON 对象', data: null });
    }
    const op = (parsed as { op?: unknown }).op;
    if (typeof op !== 'string' || op === '') {
      throw new BadRequestException({ status: 400, msg: 'step 缺少 op', data: null });
    }

    const rule = await this.prisma.rule.findUnique({ where: { id: ruleId }, select: { id: true, rewriteSteps: true } });
    if (!rule) throw new BadRequestException({ status: 400, msg: '规则不存在', data: null });

    const replaceAll = String(mode ?? 'append').toLowerCase() === 'replace';
    const next = replaceAll ? [parsed] : [...parseSteps(rule.rewriteSteps), parsed].slice(0, MAX_STEPS);

    await this.rules.update(rule.id, {
      rewriteSteps: JSON.stringify(next),
      // LEGACY / HEADERS 都不会执行 rewriteSteps，必须提升为 STEPS 才真正生效
      rewriteMode: 'STEPS',
    });
    return true;
  }

  /**
   * 用样例跑一遍整组步骤，输出前后对比。
   * delay 步骤会同步阻塞，预览必须跳过，否则一次预览要卡几秒。
   */
  @Mutation(() => RewritePreviewModel)
  async previewRewrite(
    @Args('ruleId', { type: () => ID }) ruleId: string,
    @Args('jsonSample', { type: () => String }) jsonSample: string,
  ): Promise<RewritePreviewModel> {
    const sampleText = typeof jsonSample === 'string' ? jsonSample : '';
    try {
      JSON.parse(sampleText);
    } catch {
      return { ok: false, error: 'jsonSample 不是合法 JSON' };
    }

    const rule = await this.prisma.rule.findUnique({
      where: { id: ruleId },
      select: { id: true, matchMethod: true, matchPath: true, rewriteSteps: true },
    });
    if (!rule) return { ok: false, error: '规则不存在' };

    const steps = parseSteps(rule.rewriteSteps).filter((s) => s.op !== 'delay').slice(0, MAX_STEPS);
    const ws: RewriteWorkspace = { reqHeaders: {}, resHeaders: {}, resBodyBuf: sampleText, vars: {} };
    const ctx: RewriteContext = {
      clientIp: null,
      method: String(rule.matchMethod ?? 'GET').split(',')[0].toUpperCase() || 'GET',
      path: String(rule.matchPath ?? ''),
      query: {},
      reqHeaders: {},
      resHeaders: {},
      resBody: sampleText,
      user: null,
      vars: ws.vars,
    };
    try {
      runRewriteSteps(steps, ws, ctx);
    } catch (e) {
      // runRewriteSteps 内部已逐步吞异常，这里只是兜底
      this.logger.warn(`预览执行失败: ${String(e)}`);
      return { ok: false, error: '预览执行失败' };
    }
    return { ok: true, before: sampleText, after: ws.resBodyBuf, stepsApplied: steps.length };
  }
}
