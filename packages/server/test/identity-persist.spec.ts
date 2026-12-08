import { describe, expect, it } from 'vitest';
import { SessionsService } from '../src/traffic/sessions.service';
import {
  isDroppedDeviceKey,
  persistableDeviceKey,
  PLAIN_DEVICE_KEY_MAX_LENGTH,
} from '../src/common/identity-sanitize';

/**
 * F13 身份一致性回归：
 *   1. 加密 deviceKey 绝不落库；
 *   2. 用户名是唯一主键（同一用户名只允许一行会话）；
 *   3. 非加密设备号（16 位 hex）只作辅助线索。
 *
 * 背景：客户端 `device_key` 参数历史上是 RSA 密文（1024bit，~172 字符 base64），
 * 落库后既不能反查、又把会话表撑爆、还会被当成用户名展示。
 */

/** 线上抓到的 RSA 密文形状（1024bit base64，172 字符） */
const RSA_BLOB =
  'Zk8xQ2pMb0hUcVd5bU9vRm4yS3JhRXB0U3dCdlpYRG5HY0lqTFF6T1BtU3hWYk5yUXdFZFR5VWlQb0FzRGZHaEprTHpYY3Zibk1R' +
  'd2VydHl1aW9wYXNEZkdISktMWnp4Y3Zibm1Rd2VydHl1aW9wYXNEZkdISktMWnp4Y3Zibm1Rd2VydHl1aW9wYXNEZg==';

describe('persistableDeviceKey：加密串不落库', () => {
  it('RSA 密文 → null', () => {
    expect(RSA_BLOB.length).toBeGreaterThan(96);
    expect(persistableDeviceKey(RSA_BLOB)).toBeNull();
  });

  it('16 位 hex 设备号（客户端 deviceId 格式）原样保留', () => {
    expect(persistableDeviceKey('6C5B2636DF447485')).toBe('6C5B2636DF447485');
  });

  it('明文短 deviceKey 保留，并去掉首尾空白', () => {
    expect(persistableDeviceKey('  dev-abc  ')).toBe('dev-abc');
  });

  it('超长非 base64 值也丢弃（防止别的编码混进来）', () => {
    const long = 'x'.repeat(PLAIN_DEVICE_KEY_MAX_LENGTH + 1);
    expect(persistableDeviceKey(long)).toBeNull();
  });

  it('空值 / 非字符串 → null', () => {
    expect(persistableDeviceKey('')).toBeNull();
    expect(persistableDeviceKey('   ')).toBeNull();
    expect(persistableDeviceKey(null)).toBeNull();
    expect(persistableDeviceKey(123 as never)).toBeNull();
  });

  it('isDroppedDeviceKey 能区分"没有"和"被丢弃"', () => {
    expect(isDroppedDeviceKey(RSA_BLOB)).toBe(true);
    expect(isDroppedDeviceKey('dev-abc')).toBe(false);
    expect(isDroppedDeviceKey('')).toBe(false);
  });
});

/** 极简内存版 Prisma.session（只实现 SessionsService 用到的方法） */
function makePrisma() {
  type Row = Record<string, unknown> & { id: string };
  const rows: Row[] = [];
  let seq = 0;

  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') {
        const list = v as Array<Record<string, unknown>>;
        if (!list.some((w) => matches(row, w))) return false;
        continue;
      }
      if (k === 'NOT') {
        if (matches(row, v as Record<string, unknown>)) return false;
        continue;
      }
      // Prisma 的 `field: null` = SQL IS NULL：mock 里缺省字段是 undefined，需等同 null 处理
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
      async findMany({ where = {}, orderBy, take }: { where?: Record<string, unknown>; orderBy?: Record<string, string>; take?: number }) {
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
        return take ? out.slice(0, take) : out;
      },
      async findFirst({ where = {} }: { where?: Record<string, unknown> }) {
        return rows.find((r) => matches(r, where)) ?? null;
      },
      async findUnique({ where }: { where: { id: string } }) {
        return rows.find((r) => r.id === where.id) ?? null;
      },
      async create({ data }: { data: Record<string, unknown> }) {
        const row: Row = { id: `s${++seq}`, createdAt: new Date(), ...data } as Row;
        rows.push(row);
        return row;
      },
      async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const row = rows.find((r) => r.id === where.id);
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

describe('SessionsService：用户名主键 + 加密 deviceKey 不落库', () => {
  it('登录写入时加密 deviceKey 被丢弃，用户名与 uid 都在', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({
      accountKey: '5209988076af4a34b4aadc76912a5367',
      userName: 'FZ4779118240（王玉玲）',
      deviceKey: RSA_BLOB,
      deviceId: '6c5b2636df447485',
      token: '***',
      source: 'client',
    });
    expect(row.deviceKey).toBeNull();
    expect(row.userName).toBe('FZ4779118240（王玉玲）');
    expect(row.accountKey).toBe('5209988076af4a34b4aadc76912a5367');
    // 16 位 hex 设备号归一成大写后作为辅助线索保留
    expect(row.deviceId).toBe('6C5B2636DF447485');
  });

  it('同一用户名重复登录只更新一行（哪怕 deviceKey 每次都不同）', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'FZ4779118240（王玉玲）',
      deviceKey: RSA_BLOB,
      source: 'client',
    });
    await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'FZ4779118240（王玉玲）',
      deviceKey: `${RSA_BLOB.slice(0, 168)}AAAA`,
      source: 'client',
    });
    expect(prisma.rows.length).toBe(1);
    expect(prisma.rows[0].deviceKey).toBeNull();
    expect(prisma.rows[0].active).toBe(true);
  });

  it('换设备登录同一用户名：旧行下线，不新增行', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'FZ4779118240（王玉玲）',
      deviceId: 'AAAAAAAAAAAAAAAA',
      source: 'client',
    });
    const second = await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'FZ4779118240（王玉玲）',
      deviceId: 'BBBBBBBBBBBBBBBB',
      source: 'client',
    });
    expect(prisma.rows.length).toBe(1);
    expect(second.deviceId).toBe('BBBBBBBBBBBBBBBB');
  });

  it('封禁状态不会被登录覆盖（banned 只能由 BannedService 解除）', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const first = await svc.upsertActive({ accountKey: 'uid-1', userName: 'u1', source: 'client' });
    await prisma.session.update({ where: { id: first.id }, data: { banned: true } });
    const again = await svc.upsertActive({ accountKey: 'uid-1', userName: 'u1', source: 'client' });
    expect(again.banned).toBe(true);
  });

  it('没有用户名时退回 uid 做主键（CLI 场景）', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({ accountKey: 'cli-user', source: 'cli' });
    expect(row.accountKey).toBe('cli-user');
    expect(row.userName).toBeNull();
  });

  it('touchByIdentity：只带加密 deviceKey 时不写库（没有可定位的身份）', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    await svc.upsertActive({ accountKey: 'uid-1', userName: 'u1', source: 'client' });
    const before = prisma.rows[0].lastSeenAt;
    await svc.touchByIdentity({ deviceKey: RSA_BLOB });
    expect(prisma.rows[0].lastSeenAt).toBe(before);
  });

  it('touchByIdentity：按用户名命中并刷新活跃时间', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({ accountKey: 'uid-1', userName: 'u1', source: 'client' });
    const before = row.lastSeenAt as Date;
    await svc.touchByIdentity({ userName: 'u1', deviceKey: RSA_BLOB });
    expect((prisma.rows[0].lastSeenAt as Date).getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it('非法设备号（非 16 位 hex）不写进 deviceId 列', async () => {
    const prisma = makePrisma();
    const svc = new SessionsService(prisma as never);
    const row = await svc.upsertActive({
      accountKey: 'uid-1',
      userName: 'u1',
      deviceId: 'not-a-device-id',
      source: 'client',
    });
    expect(row.deviceId).toBeNull();
  });
});
