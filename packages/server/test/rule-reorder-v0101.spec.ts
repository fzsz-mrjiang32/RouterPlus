import { describe, expect, it } from 'vitest';
import { RulesService } from '../src/rules/rules.service';

/**
 * v0.10.1 规则排序契约。
 *
 * 背景：用户反馈「规则排序需求没落实」——点 ↑↓ / 拖拽后界面看起来动了，刷新就回弹。
 * 根因有三：
 *   1. 前端只改 priority 字段、不重排数组，而模板 v-for 用的是数组顺序 → 界面无变化；
 *   2. 服务端按提交顺序给 10/20/30…，但按组过滤时提交的只是子集，与未显示规则撞号；
 *   3. 前端乐观更新只覆盖子集，与服务端全集口径不一致 → 刷新前后两张皮。
 *
 * 这里锁住服务端「全集重排」的口径：无论提交的是全集还是子集，
 * 落库后 priority 必须全局唯一、且提交项之间的相对顺序被保留。
 */

interface FakeRule {
  id: string;
  priority: number;
  createdAt: Date;
}

/** 最小 prisma 桩：只实现 reorder 用到的 findMany / $transaction / rule.update */
function makePrisma(seed: FakeRule[]) {
  const rows = seed.map((r) => ({ ...r }));
  const updates: Array<{ id: string; priority: number }> = [];
  const prisma = {
    rule: {
      findMany: async ({ orderBy }: { orderBy: Array<Record<string, 'asc' | 'desc'>> }) => {
        const sorted = [...rows].sort((a, b) => {
          for (const clause of orderBy) {
            const [field, dir] = Object.entries(clause)[0] as [keyof FakeRule, 'asc' | 'desc'];
            const av = a[field];
            const bv = b[field];
            if (av === bv) continue;
            const cmp = av < bv ? -1 : 1;
            return dir === 'asc' ? cmp : -cmp;
          }
          return 0;
        });
        return sorted.map((r) => ({ id: r.id }));
      },
      update: ({ where, data }: { where: { id: string }; data: { priority: number } }) => {
        updates.push({ id: where.id, priority: data.priority });
        const row = rows.find((r) => r.id === where.id);
        if (row) row.priority = data.priority;
        return Promise.resolve(row);
      },
    },
    $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
  };
  return { prisma, rows, updates };
}

function service(prisma: unknown): RulesService {
  // 构造只用 prisma；invalidate 是内部方法，桩对象无需提供
  return new RulesService(prisma as never);
}

const seed = (): FakeRule[] => [
  { id: 'a', priority: 10, createdAt: new Date(0) },
  { id: 'b', priority: 20, createdAt: new Date(1) },
  { id: 'c', priority: 30, createdAt: new Date(2) },
  { id: 'd', priority: 40, createdAt: new Date(3) },
];

describe('v0.10.1 规则排序：全集重排', () => {
  it('提交全集：priority 按新顺序重编号，全局唯一且递增', async () => {
    const { prisma, rows } = makePrisma(seed());
    await service(prisma).reorder([
      { id: 'd', priority: 0 },
      { id: 'b', priority: 0 },
      { id: 'a', priority: 0 },
      { id: 'c', priority: 0 },
    ]);
    const byId = new Map(rows.map((r) => [r.id, r.priority]));
    expect(byId.get('d')).toBe(10);
    expect(byId.get('b')).toBe(20);
    expect(byId.get('a')).toBe(30);
    expect(byId.get('c')).toBe(40);
    expect(new Set(rows.map((r) => r.priority)).size).toBe(4);
  });

  it('按组过滤只提交子集：子集顺序生效，未提交规则保持相对次序排后，不撞号', async () => {
    const { prisma, rows } = makePrisma(seed());
    // 只提交 a、c（模拟「按组过滤后只看到这两条」）
    await service(prisma).reorder([
      { id: 'c', priority: 0 },
      { id: 'a', priority: 0 },
    ]);
    const byId = new Map(rows.map((r) => [r.id, r.priority]));
    // 提交项在前且顺序被保留
    expect(byId.get('c')).toBe(10);
    expect(byId.get('a')).toBe(20);
    // 未提交项保持原相对次序（b 在 d 之前）排在后面
    expect(byId.get('b')).toBe(30);
    expect(byId.get('d')).toBe(40);
    // 关键：全局唯一，无撞号
    expect(new Set(rows.map((r) => r.priority)).size).toBe(4);
  });

  it('提交的 id 已不存在：跳过而不是整批回滚', async () => {
    const { prisma, rows } = makePrisma(seed());
    await service(prisma).reorder([
      { id: 'ghost', priority: 0 },
      { id: 'b', priority: 0 },
    ]);
    expect(rows.some((r) => r.id === 'ghost')).toBe(false);
    const byId = new Map(rows.map((r) => [r.id, r.priority]));
    expect(byId.get('b')).toBe(10);
    expect(new Set(rows.map((r) => r.priority)).size).toBe(4);
  });

  it('空提交直接返回，不动库', async () => {
    const { prisma, updates } = makePrisma(seed());
    await service(prisma).reorder([]);
    expect(updates.length).toBe(0);
  });
});
