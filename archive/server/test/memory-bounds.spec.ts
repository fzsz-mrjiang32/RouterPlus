import { describe, expect, it, vi } from 'vitest';
import { KickService } from '../src/kick/kick.service';
import { ApiKeyService } from '../src/api-keys/api-key.service';
import { AdminSessionService } from '../src/auth/admin-session.service';

/**
 * 内存泄漏加固回归（真实压测 + 静态审计后的收口）。
 *
 * 真实压测结论：核心 SSE/stats 路径无泄漏（强制 GC 后 heapUsed 仅 +0.9MB）。
 * 但静态审计发现三个进程级 Map 无上限，增长由管理操作驱动、正常量级极小，
 * 在「大量不同 adminId / 海量会话 / 海量 key」的异常场景下会单调增长。
 * 这些测试锁定加固后的上限行为，防止回退成无界 Map。
 */

describe('KickService 限流桶有界', () => {
  function makeKick(): KickService {
    const sessions = { findByIds: vi.fn(async () => []), hasActiveDevice: vi.fn(async () => false) };
    const config = {};
    const protocol = {};
    return new KickService(sessions as never, config as never, protocol as never);
  }

  it('大量不同 adminId 后 rates 不超过上限（不会无界增长）', async () => {
    const svc = makeKick();
    // kickSessions 会先 checkRate；findByIds 返回空数组，不触发后续网络调用
    for (let i = 0; i < 1200; i += 1) {
      await svc.kickSessions([], `admin-${i}`);
    }
    const rates = (svc as unknown as { rates: Map<string, unknown> }).rates;
    expect(rates.size).toBeLessThanOrEqual(512);
    expect(rates.size).toBeGreaterThan(0);
  });
});

describe('ApiKeyService 节流表有界 + 删除即清理', () => {
  function makeApiKey() {
    const update = vi.fn(async () => ({}));
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: 'x', ...args.data }));
    const findUnique = vi.fn(async () => null);
    const prisma = { apiKey: { update, create, findUnique, delete: vi.fn(async () => ({})) } };
    return { svc: new ApiKeyService(prisma as never), update, prisma };
  }

  it('删除密钥时同步清除节流表条目', async () => {
    const { svc } = makeApiKey();
    const touchedAt = (svc as unknown as { touchedAt: Map<string, number> }).touchedAt;
    touchedAt.set('key-to-delete', Date.now());
    await svc.remove('key-to-delete');
    expect(touchedAt.has('key-to-delete')).toBe(false);
  });

  it('海量不同 key 的 touch 使节流表保持在上限内', () => {
    const { svc } = makeApiKey();
    const touchedAt = (svc as unknown as { touchedAt: Map<string, number> }).touchedAt;
    const touch = (svc as unknown as { touch: (id: string) => void }).touch.bind(svc);
    // 用未来时间确保每次 touch 都越过 TOUCH_THROTTLE_MS，触发 set
    for (let i = 0; i < 3000; i += 1) {
      touch(`key-${i}`);
      // touch 用 Date.now() 判节流；同一毫秒内不同 id 互不节流，直接 set
    }
    expect(touchedAt.size).toBeLessThanOrEqual(2048);
  });
});

describe('AdminSessionService 节流表有界', () => {
  function makeSession() {
    const prisma = {
      adminSession: {
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 0 })),
        findUnique: vi.fn(async () => ({ revoked: false })),
        create: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: 'sid', ...args.data })),
      },
    };
    return new AdminSessionService(prisma as never);
  }

  it('海量不同 sid 的 touch 使节流表保持在上限内', async () => {
    const svc = makeSession();
    const touchedAt = (svc as unknown as { touchedAt: Map<string, number> }).touchedAt;
    for (let i = 0; i < 1000; i += 1) {
      await svc.touch(`sid-${i}`);
    }
    expect(touchedAt.size).toBeLessThanOrEqual(256);
  });
});
