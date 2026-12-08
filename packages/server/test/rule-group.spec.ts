import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { RulesService } from '../src/rules/rules.service';
import type { UserGroupService } from '../src/traffic/user-group.service';
import {
  mergeRuleDefaults,
  parseDefaultParams,
  RuleGroupService,
} from '../src/rules/rule-group.service';

/** 异步版：Nest HttpException 的业务文案在 response.msg */
async function expectMsg(promise: Promise<unknown>, fragment: string): Promise<void> {
  try {
    await promise;
  } catch (e) {
    const resp = (e as { response?: { msg?: string } }).response;
    expect(resp?.msg ?? '').toContain(fragment);
    return;
  }
  throw new Error(`期望抛出包含「${fragment}」的异常`);
}

interface FakeDb {
  ruleGroup: {
    findFirst: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  rule: {
    deleteMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    aggregate: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
}

function makeService(): { service: RuleGroupService; db: FakeDb; rules: { invalidate: ReturnType<typeof vi.fn> } } {
  const db: FakeDb = {
    ruleGroup: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async ({ data }) => ({ id: 'g1', createdAt: new Date(), ...data })),
      update: vi.fn().mockImplementation(async ({ data }) => ({ id: 'g1', ...data })),
      delete: vi.fn().mockResolvedValue({ id: 'g1' }),
    },
    rule: {
      deleteMany: vi.fn().mockResolvedValue({ count: 3 }),
      updateMany: vi.fn().mockResolvedValue({ count: 3 }),
      count: vi.fn().mockResolvedValue(3),
      aggregate: vi.fn().mockResolvedValue({ _max: { priority: 110 } }),
    },
    $transaction: vi.fn().mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const rules = { invalidate: vi.fn() };
  const service = new RuleGroupService(
    db as unknown as PrismaService,
    {} as unknown as UserGroupService,
    rules as unknown as RulesService,
  );
  return { service, db, rules };
}

describe('规则组字段与唯一性', () => {
  it('create 写入 description/color/defaultParams，缺省有合理默认值', async () => {
    const { service, db } = makeService();
    await service.create({ name: '组A', description: '描述', color: '#112233', defaultParams: '{"enabled":false}' });
    expect(db.ruleGroup.create).toHaveBeenCalledWith({
      data: { name: '组A', description: '描述', color: '#112233', defaultParams: '{"enabled":false}' },
    });

    await service.create('组B');
    expect(db.ruleGroup.create).toHaveBeenLastCalledWith({
      data: { name: '组B', description: '', color: '', defaultParams: '{}' },
    });
  });

  it('同名组拒绝创建（CONFLICT）', async () => {
    const { service, db } = makeService();
    db.ruleGroup.findFirst.mockResolvedValueOnce({ id: 'existing', name: '重复' });
    await expectMsg(service.create({ name: '重复' }), '已存在');
    expect(db.ruleGroup.create).not.toHaveBeenCalled();
  });

  it('编辑时排除自身，颜色与 defaultParams 格式校验', async () => {
    const { service, db } = makeService();
    db.ruleGroup.findUnique.mockResolvedValue({ id: 'g1', name: '原名' });
    await expectMsg(service.update('g1', { name: '原名', color: 'red' }), '#rrggbb');
    await expectMsg(service.update('g1', { name: '原名', defaultParams: 'not json' }), 'JSON');
    await service.update('g1', { name: '原名', description: '新描述' });
    expect(db.ruleGroup.update).toHaveBeenCalledWith({ where: { id: 'g1' }, data: expect.objectContaining({ name: '原名', description: '新描述' }) });
  });
});

describe('删除策略与批量启停', () => {
  it('detach（默认）：解除组内规则的分组但保留规则', async () => {
    const { service, db, rules } = makeService();
    await service.delete('g1');
    expect(db.rule.updateMany).toHaveBeenCalledWith({ where: { ruleGroupId: 'g1' }, data: { ruleGroupId: null } });
    expect(db.rule.deleteMany).not.toHaveBeenCalled();
    expect(rules.invalidate).toHaveBeenCalled();
  });

  it('cascade：删除组时一并删除组内规则', async () => {
    const { service, db } = makeService();
    await service.delete('g1', 'cascade');
    expect(db.rule.deleteMany).toHaveBeenCalledWith({ where: { ruleGroupId: 'g1' } });
    expect(db.rule.updateMany).not.toHaveBeenCalled();
    expect(db.ruleGroup.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
  });

  it('setEnabled 批量改组内规则并失效规则缓存', async () => {
    const { service, db, rules } = makeService();
    expect(await service.setEnabled('g1', false)).toBe(3);
    expect(db.rule.updateMany).toHaveBeenCalledWith({ where: { ruleGroupId: 'g1' }, data: { enabled: false } });
    expect(rules.invalidate).toHaveBeenCalled();
  });

  it('nextPriority 取组内最大值 +10；无规则时 100', async () => {
    const { service, db } = makeService();
    expect(await service.nextPriority('g1')).toBe(120);
    db.rule.aggregate.mockResolvedValueOnce({ _max: { priority: null } });
    expect(await service.nextPriority('g1')).toBe(100);
  });
});

describe('默认参数 A 组 8 项应用', () => {
  const defaults = JSON.stringify({
    enabled: false,
    priority: 123,
    matchMethod: 'GET',
    action: 'mock',
    mockStatus: 201,
    delayMs: 50,
    scopeSiteIds: '["site1"]',
    userGroupScope: 'include:g1',
    // 非 A 组字段必须被忽略
    mockBody: 'should-not-apply',
  });

  it('parseDefaultParams 只保留白名单字段', () => {
    const parsed = parseDefaultParams(defaults);
    expect(Object.keys(parsed).sort()).toEqual([
      'action', 'delayMs', 'enabled', 'matchMethod', 'mockStatus', 'priority', 'scopeSiteIds', 'userGroupScope',
    ]);
    expect(parseDefaultParams('{bad json')).toEqual({});
  });

  it('mergeRuleDefaults 填充未显式字段，不覆盖显式值', () => {
    const merged = mergeRuleDefaults(defaults, { name: 'r1', matchPath: 'api/x', enabled: true });
    expect(merged.enabled).toBe(true);
    expect(merged.priority).toBe(123);
    expect(merged.matchMethod).toBe('GET');
    expect(merged.action).toBe('mock');
    expect(merged.mockStatus).toBe(201);
    expect(merged.delayMs).toBe(50);
    expect(merged.scopeSiteIds).toBe('["site1"]');
    expect(merged.userGroupScope).toBe('include:g1');
    expect(merged.mockBody).toBeUndefined();
  });

  it('defaultParams 为空/非法时不影响建规则', () => {
    expect(mergeRuleDefaults('{}', { name: 'r2' })).toEqual({ name: 'r2' });
    expect(mergeRuleDefaults(null, { name: 'r2' })).toEqual({ name: 'r2' });
  });
});
