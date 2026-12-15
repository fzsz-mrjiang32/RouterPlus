import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import type { RuleGroup, UserGroup } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UserGroupService } from '../traffic/user-group.service';
import { RulesService } from './rules.service';
import { fromJsonText } from '../common/json-field';

/** 架构 9.1 推荐 A 组：组内新建规则的默认参数白名单 */
export const DEFAULT_PARAM_FIELDS = [
  'enabled',
  'priority',
  'matchMethod',
  'action',
  'mockStatus',
  'delayMs',
  'scopeSiteIds',
  'userGroupScope',
] as const;

export type DefaultParamField = (typeof DEFAULT_PARAM_FIELDS)[number];

/** 规则组编辑入参（GraphQL RuleGroupInput 的结构子集） */
export interface RuleGroupInputLike {
  name?: string;
  description?: string | null;
  color?: string | null;
  defaultParams?: string | null;
}

export type RuleGroupDeleteMode = 'detach' | 'cascade';

/**
 * 规则组 / 用户组 CRUD。
 *
 * 删除分组时不能留下悬空外键：Rule.ruleGroupId 与 Session.userGroupId
 * 都要处理（schema 里这两个字段没有 relation，必须手动 SetNull）。
 * 规则组名唯一性在 service 层校验（不加 DB unique，避免旧数据冲突导致迁移失败）。
 */
@Injectable()
export class RuleGroupService {
  private readonly logger = new Logger(RuleGroupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly userGroups: UserGroupService,
    private readonly rules: RulesService,
  ) {}

  findAll(): Promise<RuleGroup[]> {
    return this.prisma.ruleGroup.findMany({ orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
  }

  findAllUserGroups(): Promise<UserGroup[]> {
    return this.userGroups.list();
  }

  /** 兼容旧签名 create(name)；新调用传完整 input */
  async create(input: string | RuleGroupInputLike): Promise<RuleGroup> {
    const data = this.normalizeInput(typeof input === 'string' ? { name: input } : (input ?? {}));
    await this.assertNameUnique(data.name);
    return this.prisma.ruleGroup.create({ data });
  }

  /** 编辑组：name / description / color / defaultParams */
  async update(id: string, input: RuleGroupInputLike): Promise<RuleGroup> {
    const existing = await this.prisma.ruleGroup.findUnique({ where: { id } });
    if (!existing) throw new BadRequestException({ status: 400, msg: '规则组不存在', data: null });
    const data = this.normalizeInput(input, existing.name);
    if (data.name !== existing.name) await this.assertNameUnique(data.name, id);
    return this.prisma.ruleGroup.update({ where: { id }, data });
  }

  createUserGroup(name: string): Promise<UserGroup> {
    return this.userGroups.create(name);
  }

  async rename(id: string, name: string): Promise<RuleGroup> {
    const clean = String(name ?? '').trim();
    if (!clean) throw new BadRequestException({ status: 400, msg: '规则组名称不能为空', data: null });
    await this.assertNameUnique(clean, id);
    return this.prisma.ruleGroup.update({ where: { id }, data: { name: clean } });
  }

  renameUserGroup(id: string, name: string): Promise<UserGroup> {
    return this.userGroups.rename(id, name);
  }

  /**
   * 删除规则组。
   * - detach（默认，兼容旧行为）：组内规则解除分组但保留；
   * - cascade：组内规则一并删除。
   */
  async delete(id: string, mode: RuleGroupDeleteMode = 'detach'): Promise<boolean> {
    const strategy: RuleGroupDeleteMode = mode === 'cascade' ? 'cascade' : 'detach';
    await this.prisma.$transaction([
      strategy === 'cascade'
        ? this.prisma.rule.deleteMany({ where: { ruleGroupId: id } })
        : this.prisma.rule.updateMany({ where: { ruleGroupId: id }, data: { ruleGroupId: null } }),
      this.prisma.ruleGroup.delete({ where: { id } }),
    ]);
    this.rules.invalidate();
    this.logger.log(`规则组已删除（${strategy}）: ${id}`);
    return true;
  }

  /** 组内规则批量启停，返回影响条数 */
  async setEnabled(groupId: string, enabled: boolean): Promise<number> {
    const result = await this.prisma.rule.updateMany({
      where: { ruleGroupId: groupId },
      data: { enabled: !!enabled },
    });
    this.rules.invalidate();
    return result.count;
  }

  /** 组内规则数（删除二次确认提示用） */
  countRules(groupId: string): Promise<number> {
    return this.prisma.rule.count({ where: { ruleGroupId: groupId } });
  }

  /** 取组的 defaultParams JSON 文本；组不存在返回 '{}'（createRule 兜底不因组缺失而失败） */
  async defaultsFor(groupId: string): Promise<string> {
    const group = await this.prisma.ruleGroup.findUnique({
      where: { id: groupId },
      select: { defaultParams: true },
    });
    return group?.defaultParams ?? '{}';
  }

  /** 组内当前最大 priority + 10；无规则时从 100 起 */
  async nextPriority(groupId: string): Promise<number> {
    const agg = await this.prisma.rule.aggregate({
      where: { ruleGroupId: groupId },
      _max: { priority: true },
    });
    return (agg._max.priority ?? 90) + 10;
  }

  /** 规则组拖拽排序（F10.7）：批量写回 priority，格式与 reorderRules 一致 */
  async reorder(items: Array<{ id: string; priority: number }>): Promise<void> {
    if (!Array.isArray(items) || items.length === 0) return;
    await this.prisma.$transaction(
      items.slice(0, 200).map((it) =>
        this.prisma.ruleGroup.update({ where: { id: it.id }, data: { priority: Math.trunc(it.priority) || 0 } }),
      ),
    );
  }

  /** 输入归一化：名称必填唯一、颜色 #rrggbb、defaultParams 必须是 JSON 对象 */
  private normalizeInput(input: RuleGroupInputLike, currentName?: string): {
    name: string;
    description: string;
    color: string;
    defaultParams: string;
  } {
    const name = String(input.name ?? currentName ?? '').trim();
    if (!name) throw new BadRequestException({ status: 400, msg: '规则组名称不能为空', data: null });
    if (name.length > 120) throw new BadRequestException({ status: 400, msg: '规则组名称过长', data: null });

    const color = String(input.color ?? '').trim();
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      throw new BadRequestException({ status: 400, msg: '颜色需为 #rrggbb 格式', data: null });
    }

    const rawParams = input.defaultParams === undefined || input.defaultParams === null ? '{}' : String(input.defaultParams).trim();
    if (!rawParams) {
      return { name, description: String(input.description ?? '').trim().slice(0, 1000), color, defaultParams: '{}' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawParams);
    } catch {
      throw new BadRequestException({ status: 400, msg: 'defaultParams 不是合法 JSON', data: null });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException({ status: 400, msg: 'defaultParams 必须是 JSON 对象', data: null });
    }
    return {
      name,
      description: String(input.description ?? '').trim().slice(0, 1000),
      color,
      defaultParams: JSON.stringify(parsed),
    };
  }

  private async assertNameUnique(name: string, excludeId?: string): Promise<void> {
    const dup = await this.prisma.ruleGroup.findFirst({ where: { name } });
    if (dup && dup.id !== excludeId) {
      throw new ConflictException({ status: 409, msg: '规则组名称已存在', data: null });
    }
  }

  async deleteUserGroup(id: string): Promise<boolean> {
    return this.userGroups.remove(id);
  }
}

/**
 * 把 defaultParams JSON 文本解析成 A 组白名单内的键值。
 * 非对象 / 非法 JSON 一律降级为空对象（默认参数只做锦上添花，不能打断建规则）。
 */
export function parseDefaultParams(text: string | null | undefined): Record<string, unknown> {
  const parsed = fromJsonText<unknown>(text, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const source = parsed as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of DEFAULT_PARAM_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) out[field] = source[field];
  }
  return out;
}

/**
 * 后端兜底：前端未显式提供的 A 组字段，用组的 defaultParams 填充。
 * undefined / null 都视为"未显式提供"（建规则场景下 null 即不设置）。
 */
export function mergeRuleDefaults(
  defaultParamsText: string | null | undefined,
  explicit: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = parseDefaultParams(defaultParamsText);
  const out: Record<string, unknown> = { ...explicit };
  for (const field of DEFAULT_PARAM_FIELDS) {
    if (out[field] === undefined || out[field] === null) out[field] = defaults[field];
  }
  return out;
}
