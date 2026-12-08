import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { BannedDevice } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** 黑名单缓存 TTL：1.5s，与规则缓存同档，避免每个请求都查一次库 */
const CACHE_TTL_MS = 1_500;

/**
 * 设备封禁。
 *
 * 语义：命中 BannedDevice 的 deviceKey 在代理层直接断连（drop），不返回任何内容。
 * 缓存是"整个黑名单快照"（Set），由 ban/unban 主动失效——因为一次请求只看一个 key，
 * 但一个 key 的写入要让所有 key 的判定都立即看到正确结果，快照最简单也最不容易错。
 */
@Injectable()
export class BannedService {
  private readonly logger = new Logger(BannedService.name);
  private cache = new Set<string>();
  private cachedAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  /** 写操作后调用：下一次读会重新拉全量 */
  private invalidate(): void {
    this.cachedAt = 0;
  }

  private async snapshot(): Promise<Set<string>> {
    if (Date.now() - this.cachedAt < CACHE_TTL_MS) return this.cache;
    const rows = await this.prisma.bannedDevice.findMany({ select: { deviceKey: true } });
    this.cache = new Set(rows.map((r) => r.deviceKey));
    this.cachedAt = Date.now();
    return this.cache;
  }

  /** 是否已封禁。查库失败时退回上一份快照（已知封禁仍然生效） */
  async isBanned(deviceKey: string | null | undefined): Promise<boolean> {
    const key = typeof deviceKey === 'string' ? deviceKey.trim() : '';
    if (!key) return false;
    try {
      return (await this.snapshot()).has(key);
    } catch (e) {
      this.logger.warn(`读取封禁表失败，沿用旧快照: ${String(e)}`);
      return this.cache.has(key);
    }
  }

  /** 封禁设备 + 把该设备的历史会话标记为 banned */
  async ban(deviceKey: string, reason?: string): Promise<void> {
    const key = typeof deviceKey === 'string' ? deviceKey.trim() : '';
    if (!key) throw new BadRequestException({ status: 400, msg: 'deviceKey 不能为空', data: null });
    const why = reason && reason.trim() ? reason.trim() : null;

    await this.prisma.bannedDevice.upsert({
      where: { deviceKey: key },
      update: { reason: why },
      create: { deviceKey: key, reason: why },
    });
    await this.prisma.session.updateMany({
      where: { deviceKey: key },
      data: { banned: true, banReason: why },
    });

    this.invalidate();
    this.logger.warn(`设备已封禁: ${key}${why ? ` (${why})` : ''}`);
  }

  /** 解封：删黑名单 + 清会话上的 banned 标记 */
  async unban(deviceKey: string): Promise<void> {
    const key = typeof deviceKey === 'string' ? deviceKey.trim() : '';
    if (!key) throw new BadRequestException({ status: 400, msg: 'deviceKey 不能为空', data: null });

    await this.prisma.bannedDevice.deleteMany({ where: { deviceKey: key } });
    await this.prisma.session.updateMany({
      where: { deviceKey: key },
      data: { banned: false, banReason: null },
    });

    this.invalidate();
    this.logger.log(`设备已解封: ${key}`);
  }

  /** 批量封禁：与单条封禁语义一致（写黑名单 + 会话标记），一次事务完成 */
  async banMany(deviceKeys: string[], reason?: string): Promise<number> {
    const keys = [...new Set(deviceKeys.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean))];
    if (keys.length === 0) return 0;
    const why = reason && reason.trim() ? reason.trim() : null;
    await this.prisma.$transaction([
      ...keys.map((key) =>
        this.prisma.bannedDevice.upsert({
          where: { deviceKey: key },
          update: { reason: why },
          create: { deviceKey: key, reason: why },
        }),
      ),
      this.prisma.session.updateMany({
        where: { deviceKey: { in: keys } },
        data: { banned: true, banReason: why },
      }),
    ]);
    this.invalidate();
    this.logger.warn(`批量封禁 ${keys.length} 个设备`);
    return keys.length;
  }

  /** 批量解封 */
  async unbanMany(deviceKeys: string[]): Promise<number> {
    const keys = [...new Set(deviceKeys.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean))];
    if (keys.length === 0) return 0;
    await this.prisma.$transaction([
      this.prisma.bannedDevice.deleteMany({ where: { deviceKey: { in: keys } } }),
      this.prisma.session.updateMany({
        where: { deviceKey: { in: keys } },
        data: { banned: false, banReason: null },
      }),
    ]);
    this.invalidate();
    this.logger.log(`批量解封 ${keys.length} 个设备`);
    return keys.length;
  }

  list(): Promise<BannedDevice[]> {
    return this.prisma.bannedDevice.findMany({ orderBy: { createdAt: 'desc' } });
  }
}
