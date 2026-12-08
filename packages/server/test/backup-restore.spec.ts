import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import { BACKUP_TABLES, BackupService, type BackupSnapshot } from '../src/config/backup.service';

/**
 * v0.10.3 回归：备份/恢复必须覆盖业务表。
 *
 * 历史 bug：`exportConfig` 只导出 24 个 AppConfig 字段，
 * 规则 / 规则组 / 会话 / 封禁 / 证书 / 站点 全部不在白名单。
 * 用户点「导出配置」以为备份了整站，换机器恢复后规则全没了。
 *
 * 这里断言三件事：
 * 1. 导出确实读到每张业务表；
 * 2. 恢复走 upsert 而不是 delete+insert（幂等、不误删备份后新建的数据）；
 * 3. 敏感字段导出脱敏、恢复时不被空值覆盖。
 */

interface TableMock {
  findMany: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
}

function makePrisma(rows: Partial<Record<string, unknown[]>> = {}) {
  const tables: Record<string, TableMock> = {};
  for (const t of BACKUP_TABLES) {
    tables[t] = {
      findMany: vi.fn().mockResolvedValue(rows[t] ?? []),
      upsert: vi.fn().mockResolvedValue({}),
    };
  }
  const tx = { ...tables } as unknown as Record<string, TableMock>;
  const prisma = {
    ...tables,
    $transaction: vi.fn().mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaService;
  return { prisma, tables, tx };
}

describe('BackupService（v0.10.3 业务表备份）', () => {
  it('导出覆盖全部业务表，含规则/规则组/会话/封禁', async () => {
    const { prisma, tables } = makePrisma({
      rule: [{ id: 'r1', name: 'block-login' }],
      ruleGroup: [{ id: 'g1', name: '默认组' }],
      adminSession: [{ id: 's1', accountKey: 'u1', signKey: 'secret' }],
      bannedIp: [{ id: 'b1', ip: '8.8.8.8' }],
    });
    const svc = new BackupService(prisma);
    const snap = await svc.export();

    // 每张表都被读了一次
    for (const t of BACKUP_TABLES) expect(tables[t].findMany).toHaveBeenCalled();

    const counts = new Map(snap.counts.map((c) => [c.table, c.rows]));
    expect(counts.get('rule')).toBe(1);
    expect(counts.get('ruleGroup')).toBe(1);
    expect(counts.get('adminSession')).toBe(1);
    expect(counts.get('bannedIp')).toBe(1);
    expect(snap.data.rule).toHaveLength(1);
  });

  it('敏感字段导出脱敏：signKey / keyPem / apiToken 置空并打标', async () => {
    const { prisma } = makePrisma({
      adminSession: [{ id: 's1', accountKey: 'u1', signKey: 'secret' }],
      certificate: [{ id: 'c1', domain: 'a.com', keyPem: 'PRIVATE-KEY' }],
      dnsAccount: [{ id: 'd1', name: 'cf', apiToken: 'TOKEN' }],
    });
    const snap = await new BackupService(prisma).export();

    const session = (snap.data.adminSession as Record<string, unknown>[])[0];
    expect(session.signKey).toBeNull();
    expect(session.signKeyRedacted).toBe(true);

    const cert = (snap.data.certificate as Record<string, unknown>[])[0];
    expect(cert.keyPem).toBeNull();

    const dns = (snap.data.dnsAccount as Record<string, unknown>[])[0];
    expect(dns.apiToken).toBeNull();
  });

  it('恢复走 upsert（幂等），不是先删后插', async () => {
    const { prisma, tables } = makePrisma();
    const snap: BackupSnapshot = {
      version: 2,
      exportedAt: new Date().toISOString(),
      counts: [],
      data: { rule: [{ id: 'r1', name: 'a' }, { id: 'r2', name: 'b' }] },
    };
    const result = await new BackupService(prisma).restore(snap);

    expect(tables.rule.upsert).toHaveBeenCalledTimes(2);
    expect(tables.rule.upsert).toHaveBeenCalledWith({
      where: { id: 'r1' },
      create: { id: 'r1', name: 'a' },
      update: { id: 'r1', name: 'a' },
    });
    expect(result.totalWritten).toBe(2);
  });

  it('恢复时脱敏字段为 null 不写入（保留目标机原值）', async () => {
    const { prisma, tables } = makePrisma();
    const snap: BackupSnapshot = {
      version: 2,
      exportedAt: new Date().toISOString(),
      counts: [],
      data: {
        adminSession: [{ id: 's1', accountKey: 'u1', signKey: null, signKeyRedacted: true }],
      },
    };
    await new BackupService(prisma).restore(snap);

    const arg = tables.adminSession.upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
    };
    expect(arg.create).not.toHaveProperty('signKey');
    expect(arg.create).not.toHaveProperty('signKeyRedacted');
    expect(arg.create.accountKey).toBe('u1');
  });

  it('版本不兼容直接拒绝（不做任何写入）', async () => {
    const { prisma, tables } = makePrisma();
    const bad = { version: 1, exportedAt: '', counts: [], data: {} } as unknown as BackupSnapshot;
    await expect(new BackupService(prisma).restore(bad)).rejects.toThrow();
    expect(tables.rule.upsert).not.toHaveBeenCalled();
  });

  it('单行 upsert 失败 → 整事务抛错（不留半套数据）', async () => {
    const { prisma, tables } = makePrisma();
    tables.rule.upsert.mockRejectedValueOnce(new Error('外键缺失'));
    const snap: BackupSnapshot = {
      version: 2,
      exportedAt: new Date().toISOString(),
      counts: [],
      data: { rule: [{ id: 'r1', name: 'a' }] },
    };
    // BadRequestException 的 message 是通用文案，细节在 getResponse().msg 里
    await expect(new BackupService(prisma).restore(snap)).rejects.toMatchObject({
      response: { msg: expect.stringContaining('外键缺失') },
    });
  });

  it('preview 只统计行数，不写库', async () => {
    const { prisma, tables } = makePrisma();
    const snap: BackupSnapshot = {
      version: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      counts: [],
      data: { rule: [{ id: 'r1' }], bannedIp: [{ id: 'b1' }, { id: 'b2' }] },
    };
    const counts = await new BackupService(prisma).preview(snap);
    expect(counts.find((c) => c.table === 'rule')?.rows).toBe(1);
    expect(counts.find((c) => c.table === 'bannedIp')?.rows).toBe(2);
    expect(tables.rule.upsert).not.toHaveBeenCalled();
  });
});
