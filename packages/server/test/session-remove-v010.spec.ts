import { describe, expect, it } from 'vitest';
import { SessionsService } from '../src/traffic/sessions.service';

/**
 * v0.10.0 注销语义契约：
 *   1. 注销 = 软删（写 deletedAt），从列表彻底移除；
 *   2. 已注销身份不会被登录响应 / touch 复活；
 *   3. 列表与计数只统计未删除行。
 */

function makePrisma() {
  type Row = Record<string, unknown> & { id: string };
  const rows: Row[] = [];
  let seq = 0;

  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') {
        if (!(v as Array<Record<string, unknown>>).some((w) => matches(row, w))) return false;
        continue;
      }
      if (k === 'NOT') {
        if (matches(row, v as Record<string, unknown>)) return false;
        continue;
      }
      if (v === null) {
        if (row[k] != null) return false;
        continue;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const op = v as Record<string, unknown>;
        if ('in' in op && !(op.in as unknown[]).includes(row[k])) return false;
        continue;
      }
      if (row[k] !== v) return false;
    }
    return true;
  };

  return {
    rows,
    session: {
      async findMany({ where = {}, orderBy, take, skip }: {
        where?: Record<string, unknown>;
        orderBy?: Record<string, string>;
        take?: number;
        skip?: number;
      }) {
        let out = rows.filter((r) => matches(r, where));
        if (orderBy) {
          const [key, dir] = Object.entries(orderBy)[0] ?? [];
          if (key) {
            out = [...out].sort((a, b) => {
              const av = String(a[key] ?? '');
              const bv = String(b[key] ?? '');
              return dir === 'desc' ? (av < bv ? 1 : -1) : av > bv ? 1 : -1;
            });
          }
        }
        if (skip) out = out.slice(skip);
        return take ? out.slice(0, take) : out;
      },
      async findFirst({ where = {} }: { where?: Record<string, unknown> }) {
        return rows.find((r) => matches(r, where)) ?? null;
      },
      async findUnique({ where }: { where: { id: string } }) {
        return rows.find((r) => r.id === where.id) ?? null;
      },
      async create({ data }: { data: Record<string, unknown> }) {
        const row: Row = { id: `s${++seq}`, createdAt: new Date(), deletedAt: null, ...data } as Row;
        rows.push(row);
        return row;
      },
      async update({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return row;
      },
      async updateMany({ where = {}, data }: { where?: Record<string, unknown>; data: Record<string, unknown> }) {
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      async deleteMany({ where = {} }: { where?: Record<string, unknown> }) {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (matches(rows[i], where)) rows.splice(i, 1);
        }
        return { count: before - rows.length };
      },
      async count({ where = {} }: { where?: Record<string, unknown> }) {
        return rows.filter((r) => matches(r, where)).length;
      },
    },
  };
}

describe('v0.10.0 注销 = 从列表移除（软删）', () => {
  it('revoke 写 deletedAt，list 不再返回该会话', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'user-1',
      source: 'client',
    });
    expect((await svc.list()).items.length).toBe(1);
    expect(await svc.revoke(row.id)).toBe(true);
    expect(prisma.rows[0].deletedAt).toBeInstanceOf(Date);
    const page = await svc.list();
    expect(page.items.length).toBe(0);
    expect(page.total).toBe(0);
  });

  it('已注销身份的 lastSeenAt 不会被 touch 复活', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({ accountKey: 'uid-2', userName: 'user-2', source: 'client' });
    await svc.revoke(row.id);
    const before = prisma.rows[0].lastSeenAt;
    await svc.touch('uid-2');
    await svc.touchByDevice(null, 'user-2', 'uid-2', null);
    expect(prisma.rows[0].lastSeenAt).toBe(before);
  });

  it('注销后同用户名重新登录会新建行，而非复用已删除行', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const first = await svc.upsertActive({ accountKey: 'uid-3', userName: 'user-3', source: 'client' });
    await svc.revoke(first.id);
    const second = await svc.upsertActive({ accountKey: 'uid-3', userName: 'user-3', source: 'client' });
    expect(second.id).not.toBe(first.id);
    expect((await svc.list()).items.length).toBe(1);
    expect((await svc.list()).items[0].id).toBe(second.id);
    expect(prisma.rows[0].deletedAt).toBeInstanceOf(Date);
  });
});
