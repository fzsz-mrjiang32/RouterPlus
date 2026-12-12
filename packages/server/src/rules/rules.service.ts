import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma, Rule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { buildRuleIndex, type RuleIndex } from '../common/rule-index';
import { normalizeRulePath } from '../common/path';
import { ruleInScope, ruleInUserGroupScope } from '../common/rule-scope';
import { redactObject } from '../common/redact';
import { EngineService } from '../engine/engine.service';

/**
 * 写库前统一补前导斜杠（v0.10.1 路径语义）。
 * create 的 matchPath 是 string；update 既可能是 string 也可能是 { set }，
 * 两种形态都要覆盖，否则「编辑规则」这条路径会漏掉归一化。
 */
function withNormalizedPath<T extends { matchPath?: unknown }>(data: T): T {
  const raw = data.matchPath;
  if (typeof raw === 'string') {
    return { ...data, matchPath: normalizeRulePath(raw) };
  }
  if (raw && typeof raw === 'object' && 'set' in raw) {
    const set = (raw as { set?: unknown }).set;
    if (typeof set === 'string') {
      return { ...data, matchPath: { ...(raw as object), set: normalizeRulePath(set) } };
    }
  }
  return data;
}

/**
 * 规则引擎：matchAll 返回所有命中的启用规则（按 priority 升序），
 * match 返回第一条命中规则（向后兼容）。
 * 内存缓存 1.5s 自动刷新 + 写操作立即失效，满足"保存后 5 秒内生效"。
 */
@Injectable()
export class RulesService {
  private readonly logger = new Logger(RulesService.name);
  private cache: Rule[] = [];
  private cachedAt = 0;
  private static readonly TTL = 1_500;
  /** v2.0.0-a3：匹配索引缓存，随规则缓存刷新重建（非通配 O(1) 命中） */
  private matchIndex: RuleIndex<Rule> | null = null;
  private indexedRules: Rule[] | null = null;
  /** 规则写入后的 engine 同步去抖定时器（合并连续保存，避免每次保存都打一次控制面） */
  private engineSyncTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    /**
     * v2.0.0-a2：规则写操作后自动把新规则集推给预览版 engine。
     * Optional：单测按位构造（new RulesService(prisma)）与裁剪部署都不受影响。
     */
    @Optional() private readonly engine?: EngineService,
  ) {}

  invalidate(): void {
    this.cachedAt = 0;
    this.scheduleEngineSync();
  }

  /**
   * 规则变更 → 300ms 去抖后自动下发（仅当预览引擎开关打开）。
   * 之前必须到设置页点「同步规则」才生效，用户改完规则忘了点就会以为规则没起作用。
   */
  private scheduleEngineSync(): void {
    if (!this.engine || this.engineSyncTimer) return;
    this.engineSyncTimer = setTimeout(() => {
      this.engineSyncTimer = null;
      void this.engine!
        .isEnabled()
        .then((on) => (on ? this.engine!.syncRules() : undefined))
        .catch((e) => this.logger.debug(`engine 自动同步规则失败: ${String(e)}`));
    }, 300);
    this.engineSyncTimer.unref?.();
  }

  /**
   * 读取规则。Prisma 默认 select 返回全部标量字段，因此
   * rewriteMode / rewriteReqHeaders / rewriteResHeaders / rewriteSteps /
   * rewriteVariables / ruleGroupId / userGroupScope 以及阶段 B 新增的
   * dropMode / redirectTo / redirectStatus / overrideStatus / condition /
   * responseFile / responseFileType / smartContentType 都会随 Rule 一起载入。
   * 一旦改成显式 select，必须把上面这些字段补齐，否则代理层读不到动作配置。
   */
  private loadRules(): Promise<Rule[]> {
    return this.prisma.rule.findMany({
      where: { enabled: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
  }

  private async activeRules(): Promise<Rule[]> {
    const now = Date.now();
    if (now - this.cachedAt < RulesService.TTL) return this.cache;
    this.cache = await this.loadRules();
    this.cachedAt = now;
    return this.cache;
  }

  /**
   * 返回所有命中的启用规则。
   * @param userGroupId 身份模块校验通过后的用户组 id；null 表示未识别到用户组
   */
  async matchAll(
    method: string,
    rawPath: string,
    siteId: string | null = null,
    userGroupId: string | null = null,
  ): Promise<Rule[]> {
    const rules = await this.activeRules();
    // v2.0.0-a3：用索引做「方法 + 路径」匹配（非通配 O(1)），只对命中候选再做作用域校验。
    // 索引按规则数组身份缓存，规则缓存刷新后自动重建。
    if (this.indexedRules !== rules || !this.matchIndex) {
      this.matchIndex = buildRuleIndex(rules);
      this.indexedRules = rules;
    }
    const candidates = this.matchIndex.matchAll(method, rawPath);
    // 没有用户组身份时不做用户组作用域校验（exclude 规则仍按无限制处理）
    const verifyEnabled = userGroupId !== null && userGroupId !== '';
    return candidates.filter(
      (rule) => ruleInScope(rule, siteId) && ruleInUserGroupScope(rule, userGroupId, verifyEnabled),
    );
  }

  async match(method: string, rawPath: string): Promise<Rule | null> {
    const all = await this.matchAll(method, rawPath);
    return all.length > 0 ? all[0] : null;
  }

  list(): Promise<Rule[]> {
    return this.prisma.rule.findMany({ orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
  }

  /** 单条规则（含统计/透传字段）；不存在时返回 null */
  async findById(id: string): Promise<Rule | null> {
    return this.prisma.rule.findUnique({ where: { id } });
  }

  async create(data: Prisma.RuleCreateInput): Promise<Rule> {
    const rule = await this.prisma.rule.create({ data: withNormalizedPath(data) });
    this.invalidate();
    return rule;
  }

  async update(id: string, data: Prisma.RuleUpdateInput): Promise<Rule> {
    const rule = await this.prisma.rule.update({ where: { id }, data: withNormalizedPath(data) });
    this.invalidate();
    return rule;
  }

  async remove(id: string): Promise<boolean> {
    // 幂等删除：规则已不存在时也返回成功，避免因为另一个标签页先删了而报错
    await this.prisma.rule.deleteMany({ where: { id } });
    this.invalidate();
    return true;
  }

  async toggle(id: string, enabled: boolean): Promise<Rule> {
    const rule = await this.prisma.rule.update({ where: { id }, data: { enabled } });
    this.invalidate();
    return rule;
  }

  /** 批量操作统一上限，避免一次事务拖垮 SQLite */
  static readonly BATCH_LIMIT = 200;

  private checkBatch(ids: string[]): string[] {
    if (!Array.isArray(ids)) {
      throw new BadRequestException({ status: 400, msg: 'batch_limit_exceeded', data: null });
    }
    if (ids.length > RulesService.BATCH_LIMIT) {
      throw new BadRequestException({ status: 400, msg: 'batch_limit_exceeded', data: null });
    }
    return [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  }

  async batchToggle(ids: string[], enabled: boolean): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const result = await this.prisma.$transaction(
      clean.map((id) => this.prisma.rule.update({ where: { id }, data: { enabled } })),
    );
    this.invalidate();
    return result.length;
  }

  async batchDelete(ids: string[]): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const result = await this.prisma.rule.deleteMany({ where: { id: { in: clean } } });
    this.invalidate();
    return result.count;
  }

  /** 从 start 开始按 step 递增设置 priority（线性执行，不跳号） */
  async batchSetPriority(ids: string[], start: number, step: number): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const base = Number.isFinite(start) ? Math.trunc(start) : 100;
    const delta = Number.isFinite(step) ? Math.trunc(step) : 10;
    const rows = await this.prisma.rule.findMany({ where: { id: { in: clean } }, select: { id: true } });
    const order = new Map(clean.map((id, i) => [id, i]));
    const sorted = rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    await this.prisma.$transaction(
      sorted.map((row, i) =>
        this.prisma.rule.update({ where: { id: row.id }, data: { priority: base + i * delta } }),
      ),
    );
    this.invalidate();
    return sorted.length;
  }

  async moveToGroup(ids: string[], groupId: string | null): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const result = await this.prisma.rule.updateMany({
      where: { id: { in: clean } },
      data: { ruleGroupId: groupId },
    });
    this.invalidate();
    return result.count;
  }

  /** 导出前统一脱敏，避免把 token / cookie 等配置带出去 */
  /** 批量设置用户组生效范围（include:g1,g2 / exclude:g1） */
  async setUserGroupScope(ids: string[], scope: string): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const value = typeof scope === 'string' ? scope.trim().slice(0, 512) : '';
    const result = await this.prisma.rule.updateMany({
      where: { id: { in: clean } },
      data: { userGroupScope: value },
    });
    this.invalidate();
    return result.count;
  }

  async exportRules(ids: string[]): Promise<string> {
    const clean = this.checkBatch(ids);
    const rules = clean.length > 0
      ? await this.prisma.rule.findMany({ where: { id: { in: clean } } })
      : [];
    return JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        rules: rules.map((rule) => redactObject(rule)),
      },
      null,
      2,
    );
  }

  /** 批量改 priority（前端拖拽排序后调用） */
  /**
   * 批量写回 priority（拖拽 / ↑↓ / 批量排序共用入口）。
   *
   * v0.10.1 修复三处「排序不生效」的真实缺陷：
   * 1. 原实现按 items 顺序给 10/20/30…，但前端在**按组过滤**时传来的 items 只是
   *    当前可见的子集，重排后这些规则会与未显示的规则撞号 → 刷新后顺序错乱。
   *    现在先取全库规则，把可见集按 items 的新顺序摊开，未涉及的规则保持相对次序
   *    排在后面，最后对**全集**重新编号，保证 priority 全局唯一且稳定。
   * 2. 事务里逐个 update 会与唯一约束/并发写互相打架；改为同一事务内串行写，
   *    并在写完后 invalidate 缓存（原本已有，保留）。
   * 3. 传入的 id 若已不存在（别处删了），不再让整批事务回滚，跳过即可。
   */
  async reorder(items: Array<{ id: string; priority: number }>): Promise<void> {
    const ordered = items.filter((it) => it && typeof it.id === 'string');
    if (ordered.length === 0) return;

    // 全库当前顺序（与列表同一口径：priority asc, createdAt asc）
    const all = await this.prisma.rule.findMany({
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      select: { id: true },
    });
    const existing = new Set(all.map((r) => r.id));

    // 新顺序 = 提交顺序中仍存在的 + 其余未提交规则（保持原相对次序）
    const submitted = ordered.map((it) => it.id).filter((id) => existing.has(id));
    const submittedSet = new Set(submitted);
    const rest = all.map((r) => r.id).filter((id) => !submittedSet.has(id));
    const finalOrder = [...submitted, ...rest];

    await this.prisma.$transaction(
      finalOrder.map((id, i) => this.prisma.rule.update({ where: { id }, data: { priority: (i + 1) * 10 } })),
    );
    this.invalidate();
  }
}
