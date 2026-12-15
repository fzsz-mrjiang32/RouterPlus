import { Args, Field, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, Logger, UseGuards } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RulesService } from '../rules/rules.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  WAF_GROUP_NAME,
  WAF_PRESETS,
  WAF_RULE_PRIORITY_BASE,
  buildConditionJson,
  buildRuleName,
  findPreset,
  presetNote,
  usablePatterns,
  type WafPreset,
} from '../rules/waf-presets';

/** 控制台侧的预设状态：是否启用 + 已落地的规则条数 */
@ObjectType('WafPresetInfo')
export class WafPresetInfoModel {
  @Field() key!: string;
  @Field() name!: string;
  @Field() description!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) ruleCount!: number;
}

/**
 * WAF 预设组接口。
 *
 * - 预设本身不落库，落库的是"按预设展开出来的 block 规则"，分组固定为 `WAF 预设`；
 * - enable 幂等：先删掉同预设的旧规则再重建，重复点不会翻倍；
 * - disable 只把规则置为 enabled=false，保留配置便于用户微调后手动再启用；
 * - 每次写完都 invalidate 规则缓存，保证"启用后 2 秒内生效"。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class WafResolver {
  private readonly logger = new Logger(WafResolver.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rules: RulesService,
  ) {}

  /** 取（或按需创建）预设专用规则组 */
  private async ensureGroup(create: boolean): Promise<string | null> {
    const found = await this.prisma.ruleGroup.findFirst({
      where: { name: WAF_GROUP_NAME },
      select: { id: true },
    });
    if (found) return found.id;
    if (!create) return null;
    const created = await this.prisma.ruleGroup.create({ data: { name: WAF_GROUP_NAME }, select: { id: true } });
    this.logger.log(`已创建 WAF 预设分组: ${created.id}`);
    return created.id;
  }

  @Query(() => [WafPresetInfoModel])
  async wafPresets(): Promise<WafPresetInfoModel[]> {
    const groupId = await this.ensureGroup(false);
    if (!groupId) {
      return WAF_PRESETS.map((preset) => ({
        key: preset.key,
        name: preset.name,
        description: preset.description,
        enabled: false,
        ruleCount: 0,
      }));
    }

    const rows = await this.prisma.rule.findMany({
      where: { ruleGroupId: groupId },
      select: { note: true, enabled: true },
    });

    return WAF_PRESETS.map((preset) => {
      const tag = presetNote(preset.key);
      const owned = rows.filter((row) => row.note === tag);
      return {
        key: preset.key,
        name: preset.name,
        description: preset.description,
        enabled: owned.some((row) => row.enabled),
        ruleCount: owned.length,
      };
    });
  }

  /**
   * 启用预设：删除同预设旧规则后按 patterns 重建。
   * 返回新建的规则条数（0 表示该预设没有可落地的模式）。
   */
  @Mutation(() => Int)
  async enableWafPreset(@Args('key', { type: () => String }) key: string): Promise<number> {
    const preset = this.requirePreset(key);
    const groupId = await this.ensureGroup(true);
    if (!groupId) throw new BadRequestException({ status: 400, msg: '无法创建 WAF 预设分组', data: null });

    const patterns = usablePatterns(preset);
    if (patterns.length === 0) {
      throw new BadRequestException({ status: 400, msg: '该预设没有可用的匹配模式', data: null });
    }

    const tag = presetNote(preset.key);
    const data: Prisma.RuleCreateManyInput[] = [];
    patterns.forEach((pattern, index) => {
      const condition = buildConditionJson(pattern);
      // buildConditionJson 与 usablePatterns 同源，这里只是兜底，避免写入 fail-open 的空条件
      if (!condition) return;
      data.push({
        name: buildRuleName(preset, index),
        enabled: true,
        priority: WAF_RULE_PRIORITY_BASE + index,
        matchMethod: '*',
        // v0.10.1：规则路径统一带前导斜杠，/* = 匹配全部（与 * 等价）
        matchPath: '/*',
        action: 'block',
        delayMs: null,
        note: tag,
        scopeSiteIds: '[]',
        rewriteMode: 'LEGACY',
        rewriteResHeaders: '{}',
        rewriteReqHeaders: '{}',
        rewriteSteps: '[]',
        rewriteVariables: '{}',
        ruleGroupId: groupId,
        userGroupScope: '',
        dropMode: 'silent',
        redirectStatus: 302,
        overrideStatus: null,
        condition,
        smartContentType: true,
      });
    });
    if (data.length === 0) {
      throw new BadRequestException({ status: 400, msg: '该预设没有可用的匹配模式', data: null });
    }

    const count = await this.prisma.$transaction(async (tx) => {
      await tx.rule.deleteMany({ where: { ruleGroupId: groupId, note: tag } });
      const result = await tx.rule.createMany({ data });
      return result.count;
    });
    this.rules.invalidate();
    this.logger.log(`已启用 WAF 预设 ${preset.key}，新建 ${count} 条规则`);
    return count;
  }

  /** 停用预设：把该预设的规则整体置为 disabled，返回影响的条数 */
  @Mutation(() => Int)
  async disableWafPreset(@Args('key', { type: () => String }) key: string): Promise<number> {
    const preset = this.requirePreset(key);
    const groupId = await this.ensureGroup(false);
    if (!groupId) return 0;
    const result = await this.prisma.rule.updateMany({
      where: { ruleGroupId: groupId, note: presetNote(preset.key), enabled: true },
      data: { enabled: false },
    });
    this.rules.invalidate();
    this.logger.log(`已停用 WAF 预设 ${preset.key}，影响 ${result.count} 条规则`);
    return result.count;
  }

  private requirePreset(key: string): WafPreset {
    const preset = findPreset(key);
    if (!preset) {
      throw new BadRequestException({ status: 400, msg: `未知的 WAF 预设: ${key || '(空)'}`, data: null });
    }
    return preset;
  }
}
