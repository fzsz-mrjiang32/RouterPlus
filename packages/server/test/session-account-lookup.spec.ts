import { describe, expect, it, vi } from 'vitest';
import { SessionsService } from '../src/traffic/sessions.service';

/**
 * v0.11.3 回归：只带 uid 的业务请求（userLogoutControl / 日志上报 / 锁屏轮询）
 * 没有 device_key / Authorization，前端详情过去只能显示 `uid 520998…`，
 * 即使用户早已登录、会话表里存了真人 userName。
 *
 * SessionsService.findUserNameByAccountKey 从持久化会话表按 accountKey(uid) 反查真人，
 * 让这类请求也能关联到用户。
 */

const UID = '5209988076af4a34b4aadc76912a5369';
const USER = 'FZ4779118240';

function makeService(rows: Array<{ accountKey: string; userName: string | null; lastSeenAt: Date }>) {
  const findFirst = vi.fn(async (args: { where: { accountKey: string } }) => {
    const hits = rows.filter((r) => r.accountKey === args.where.accountKey && r.userName);
    hits.sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
    return hits[0] ?? null;
  });
  const prisma = { session: { findFirst } } as never;
  return { service: new SessionsService(prisma), findFirst };
}

describe('findUserNameByAccountKey（uid → 真人反查）', () => {
  it('按 uid 反查到真人 userName', async () => {
    const { service } = makeService([
      { accountKey: UID, userName: USER, lastSeenAt: new Date('2026-12-09T18:00:00Z') },
    ]);
    expect(await service.findUserNameByAccountKey(UID)).toBe(USER);
  });

  it('多条同 uid 会话时取最近活跃的真人，跳过 userName 为空的占位行', async () => {
    const { service } = makeService([
      { accountKey: UID, userName: null, lastSeenAt: new Date('2026-12-09T19:00:00Z') },
      { accountKey: UID, userName: USER, lastSeenAt: new Date('2026-12-09T18:00:00Z') },
    ]);
    expect(await service.findUserNameByAccountKey(UID)).toBe(USER);
  });

  it('查不到返回 null，且 10s 内命中缓存不再查库', async () => {
    const { service, findFirst } = makeService([]);
    expect(await service.findUserNameByAccountKey(UID)).toBeNull();
    expect(await service.findUserNameByAccountKey(UID)).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('uid 为空或 unknown 直接返回 null，不查库', async () => {
    const { service, findFirst } = makeService([]);
    expect(await service.findUserNameByAccountKey(null)).toBeNull();
    expect(await service.findUserNameByAccountKey('')).toBeNull();
    expect(await service.findUserNameByAccountKey('unknown')).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});
