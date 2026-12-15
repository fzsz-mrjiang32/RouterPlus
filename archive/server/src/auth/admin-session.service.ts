import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';

/** lastSeenAt 写库节流：同一会话 10 秒内只写一次，避免每个请求都打 SQLite */
const TOUCH_THROTTLE_MS = 10_000;
/** 节流表上限：单点登录通常只有 1 个活跃 sid，此处仅防异常情况下的无界增长 */
const TOUCH_MAP_MAX = 256;

/**
 * 管理端会话（单点登录）。
 *
 * - 同一时间只允许一个未 revoked 的会话：新建时把其它会话全部置 revoked，
 *   旧浏览器下一次请求就会 401（JWT 里的 sid 还在，但会话已失效）。
 * - 每条会话带独立 signKey（32 字节随机），HMAC 中间件按 sid 取出后重算签名。
 * - v0.7.6（审计 M-4）：signKey 不再明文落库，改为运行时派生
 *   HMAC-SHA256(JWT_SECRET, "admin-signkey:"+sid)。数据库只存空串，
 *   DB 文件泄露不再等于 HMAC 密钥泄露；派生值仍逐会话唯一。
 * - 只存库不存内存：进程重启后旧 token 仍然失效（sid 已 revoked 且新建时清空）。
 */
@Injectable()
export class AdminSessionService {
  private readonly logger = new Logger(AdminSessionService.name);
  /** sid -> 上次写 lastSeenAt 的时间，仅用于节流 */
  private readonly touchedAt = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  /** 由 sid + JWT_SECRET 派生该会话的 HMAC signKey（不落库，审计 M-4） */
  private deriveSignKey(sid: string): string {
    const secret = process.env.JWT_SECRET ?? '';
    return createHmac('sha256', secret).update(`admin-signkey:${sid}`).digest('hex');
  }

  /** 新建会话，并把其它所有未撤销会话置 revoked（同一时间只允许一个活跃） */
  async create(ip: string | null, ua: string | null): Promise<{ sid: string; signKey: string }> {
    const revoked = await this.prisma.adminSession.updateMany({
      where: { revoked: false },
      data: { revoked: true },
    });
    if (revoked.count > 0) this.logger.log(`已顶掉 ${revoked.count} 个旧管理会话`);

    const row = await this.prisma.adminSession.create({
      data: { ip, userAgent: ua, signKey: '' },
    });
    this.touchedAt.set(row.id, Date.now());
    this.logger.log(`新建管理会话 ${row.id}（ip=${ip ?? '-'}）`);
    return { sid: row.id, signKey: this.deriveSignKey(row.id) };
  }

  /** JWT 校验时调用：sid 存在且未 revoked */
  async isActive(sid: string): Promise<boolean> {
    if (!sid) return false;
    const row = await this.prisma.adminSession.findUnique({
      where: { id: sid },
      select: { revoked: true },
    });
    return !!row && !row.revoked;
  }

  /** 刷新最近活跃时间（节流，失败不抛错：活跃时间不影响鉴权结论） */
  async touch(sid: string): Promise<void> {
    if (!sid) return;
    const now = Date.now();
    const last = this.touchedAt.get(sid) ?? 0;
    if (now - last < TOUCH_THROTTLE_MS) return;
    if (!this.touchedAt.has(sid) && this.touchedAt.size >= TOUCH_MAP_MAX) {
      const oldest = this.touchedAt.keys().next().value;
      if (oldest !== undefined) this.touchedAt.delete(oldest);
    }
    this.touchedAt.set(sid, now);
    try {
      await this.prisma.adminSession.update({ where: { id: sid }, data: { lastSeenAt: new Date(now) } });
    } catch {
      /* 会话刚被 revoke / 删除时 update 会失败，忽略即可 */
    }
  }

  /** 全部下线（登出 / 手动踢人） */
  async revokeAll(): Promise<void> {
    await this.prisma.adminSession.updateMany({ where: { revoked: false }, data: { revoked: true } });
    this.touchedAt.clear();
  }

  /** 取签名密钥（HMAC 中间件用）：sid 不存在或已 revoke 返回 null；密钥运行时派生，不读库 */
  async signKeyFor(sid: string): Promise<string | null> {
    if (!sid) return null;
    const row = await this.prisma.adminSession.findUnique({
      where: { id: sid },
      select: { revoked: true },
    });
    if (!row || row.revoked) return null;
    return this.deriveSignKey(sid);
  }
}
