import { Args, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { StrategyService, type StrategyIssue } from '../strategy/strategy.service';
import { AppConfigService } from '../config/app-config.service';
import { lookupStrategyOwner } from '../strategy/strategy-lookup';

/** 校验问题（编辑器右侧"问题"面板） */
@ObjectType('StrategyIssue')
export class StrategyIssueModel {
  @Field() level!: string;
  @Field() path!: string;
  @Field() message!: string;
}

@ObjectType('StrategyTemplate')
export class StrategyTemplateModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() source!: string;
  @Field() originalJson!: string;
  @Field() draftJson!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Date) createdAt!: Date;
  @Field(() => Date) updatedAt!: Date;
}

@ObjectType('StrategyTemplatePage')
export class StrategyTemplatePageModel {
  @Field(() => [StrategyTemplateModel]) items!: StrategyTemplateModel[];
  @Field(() => Int) total!: number;
  @Field() hasMore!: boolean;
}

/** 解析结果：policyJson / envelopeJson 都是 JSON 字符串，前端 parse 后渲染 */
@ObjectType('StrategyParseResult')
export class StrategyParseResultModel {
  @Field() ok!: boolean;
  @Field() hadEnvelope!: boolean;
  @Field() policyJson!: string;
  @Field() envelopeJson!: string;
  @Field(() => [StrategyIssueModel]) issues!: StrategyIssueModel[];
}

@ObjectType('StrategyGenerateResult')
export class StrategyGenerateResultModel {
  @Field() json!: string;
  @Field() policyJson!: string;
  @Field(() => [String]) changed!: string[];
  @Field(() => [String]) notes!: string[];
  @Field(() => [StrategyIssueModel]) issues!: StrategyIssueModel[];
}

@ObjectType('StrategyChange')
export class StrategyChangeModel {
  @Field() path!: string;
  @Field() beforeJson!: string;
  @Field() afterJson!: string;
}

@ObjectType('StrategyDiffResult')
export class StrategyDiffResultModel {
  @Field() ok!: boolean;
  @Field(() => [StrategyChangeModel]) changes!: StrategyChangeModel[];
  @Field(() => [StrategyIssueModel]) issues!: StrategyIssueModel[];
}

@ObjectType('StrategyCatalog')
export class StrategyCatalogModel {
  /** 字段目录 + 三块专用编辑器码表，整体 JSON（前端按需渲染，避免几十个 ObjectType） */
  @Field() json!: string;
}

/** 反查命中的身份（token 已丢弃，accountKey 才是主键） */
@ObjectType('StrategyIdentity')
export class StrategyIdentityModel {
  @Field() accountKey!: string;
  @Field(() => String, { nullable: true }) displayName?: string | null;
  @Field(() => String, { nullable: true }) name?: string | null;
  @Field(() => String, { nullable: true }) organName?: string | null;
}

@ObjectType('StrategyLookupResult')
export class StrategyLookupResultModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) message?: string | null;
  @Field(() => [StrategyIdentityModel]) identities!: StrategyIdentityModel[];
  @Field() deviceId!: string;
  @Field() cached!: boolean;
}

@InputType()
export class CreateStrategyTemplateInput {
  @Field() name!: string;
  @Field() raw!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** traffic | paste | manual */
  @Field(() => String, { nullable: true }) source?: string | null;
}

@InputType()
export class UpdateStrategyTemplateInput {
  @Field(() => ID) id!: string;
  @Field(() => String, { nullable: true }) name?: string | null;
  @Field(() => String, { nullable: true }) draftJson?: string | null;
  @Field(() => String, { nullable: true }) note?: string | null;
}

@InputType()
export class StrategyLookupInput {
  /** 16 位设备号，或用户粘贴的一段文本 */
  @Field(() => String, { nullable: true }) raw?: string | null;
  @Field(() => String, { nullable: true }) deviceId?: string | null;
}

function toIssueModel(i: StrategyIssue): StrategyIssueModel {
  return { level: i.level, path: i.path, message: i.message };
}

/**
 * 策略编辑器（F13）。
 *
 * 数据来源两条：控制台粘贴的 JSON、流量页里抓到的 getUserStrategy 响应。
 * 服务端只做解析/规范化/校验/生成，不替用户决定策略内容——
 * 这样"以原 JSON 为基底改几个字段"和"从零手写"走的是同一套校验。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class StrategyResolver {
  constructor(
    private readonly strategy: StrategyService,
    private readonly config: AppConfigService,
  ) {}

  @Query(() => StrategyCatalogModel)
  strategyCatalog(): StrategyCatalogModel {
    return { json: JSON.stringify(this.strategy.catalog()) };
  }

  /**
   * 反查设备归属（F12.3）：输入 16 位设备号，输出 uid/displayName/organName。
   * 端点只从服务端配置取，不接受前端传入（避免把 GraphQL 变成 SSRF 代理）。
   */
  @Query(() => StrategyLookupResultModel)
  async lookupStrategyOwner(
    @Args('input', { nullable: true }) input?: StrategyLookupInput,
  ): Promise<StrategyLookupResultModel> {
    const cfg = await this.config.get();
    if (!cfg.deviceLookupEnabled) {
      return {
        ok: false,
        message: '设备反查未启用：请先在「设置 → 安全」开启 deviceLookupEnabled。',
        identities: [],
        deviceId: '',
        cached: false,
      };
    }
    const r = await lookupStrategyOwner({
      raw: input?.raw,
      deviceId: input?.deviceId,
      endpoint: cfg.deviceLookupUrl || undefined,
    });
    return {
      ok: r.ok,
      message: r.message,
      identities: r.identities,
      deviceId: r.deviceId,
      cached: r.cached,
    };
  }

  @Query(() => StrategyParseResultModel)
  parseStrategy(@Args('raw', { type: () => String }) raw: string): StrategyParseResultModel {
    const r = this.strategy.parse(raw);
    return {
      ok: r.ok,
      hadEnvelope: r.hadEnvelope,
      policyJson: JSON.stringify(r.policy, null, 2),
      envelopeJson: JSON.stringify(r.envelope, null, 2),
      issues: r.issues.map(toIssueModel),
    };
  }

  @Query(() => StrategyGenerateResultModel)
  generateStrategy(
    @Args('originalRaw', { type: () => String }) originalRaw: string,
    @Args('overridesJson', { type: () => String, nullable: true }) overridesJson?: string,
    @Args('bumpRandomNum', { type: () => Boolean, nullable: true }) bumpRandomNum?: boolean,
  ): StrategyGenerateResultModel {
    const original = this.strategy.parse(originalRaw);
    let overrides: Record<string, unknown> = {};
    if (overridesJson && overridesJson.trim()) {
      try {
        const parsed = JSON.parse(overridesJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          overrides = parsed as Record<string, unknown>;
        }
      } catch {
        // 覆盖项写坏不该 500：交给下面的 issues 提示
        const gen = this.strategy.generate(original.policy, {});
        return {
          json: gen.json,
          policyJson: JSON.stringify(gen.policy, null, 2),
          changed: gen.changed,
          notes: [...gen.notes, '覆盖项不是合法 JSON，已忽略'],
          issues: gen.issues.map(toIssueModel),
        };
      }
    }
    const gen = this.strategy.generate(original.policy, overrides, { bumpRandomNum });
    return {
      json: gen.json,
      policyJson: JSON.stringify(gen.policy, null, 2),
      changed: gen.changed,
      notes: gen.notes,
      issues: gen.issues.map(toIssueModel),
    };
  }

  @Query(() => StrategyDiffResultModel)
  diffStrategy(
    @Args('before', { type: () => String }) before: string,
    @Args('after', { type: () => String }) after: string,
  ): StrategyDiffResultModel {
    const d = this.strategy.diff(before, after);
    return {
      ok: d.ok,
      changes: d.changes.map((c) => ({
        path: c.path,
        beforeJson: JSON.stringify(c.before ?? null),
        afterJson: JSON.stringify(c.after ?? null),
      })),
      issues: d.issues.map(toIssueModel),
    };
  }

  @Query(() => StrategyParseResultModel)
  async strategyFromTraffic(@Args('trafficId', { type: () => ID }) trafficId: string): Promise<StrategyParseResultModel> {
    const { raw } = await this.strategy.fromTraffic(trafficId);
    const r = this.strategy.parse(raw);
    return {
      ok: r.ok,
      hadEnvelope: r.hadEnvelope,
      policyJson: JSON.stringify(r.policy, null, 2),
      envelopeJson: JSON.stringify(r.envelope, null, 2),
      issues: r.issues.map(toIssueModel),
    };
  }

  @Query(() => StrategyTemplatePageModel)
  async strategyTemplates(
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('offset', { type: () => Int, nullable: true }) offset?: number,
  ): Promise<StrategyTemplatePageModel> {
    return this.strategy.list(limit ?? 50, offset ?? 0);
  }

  @Query(() => StrategyTemplateModel)
  strategyTemplate(@Args('id', { type: () => ID }) id: string): Promise<StrategyTemplateModel> {
    return this.strategy.get(id);
  }

  @Mutation(() => StrategyTemplateModel)
  createStrategyTemplate(@Args('input') input: CreateStrategyTemplateInput): Promise<StrategyTemplateModel> {
    return this.strategy.create({
      name: input.name,
      raw: input.raw,
      note: input.note ?? null,
      source: input.source ?? 'paste',
    });
  }

  @Mutation(() => StrategyTemplateModel)
  updateStrategyTemplate(@Args('input') input: UpdateStrategyTemplateInput): Promise<StrategyTemplateModel> {
    return this.strategy.update(input.id, {
      name: input.name ?? undefined,
      draftJson: input.draftJson ?? undefined,
      note: input.note,
    });
  }

  @Mutation(() => Boolean)
  async deleteStrategyTemplate(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    await this.strategy.remove(id);
    return true;
  }
}
