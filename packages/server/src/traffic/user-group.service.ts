import { Injectable, Logger } from '@nestjs/common';
import type { UserGroup } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** groupOfDevice 的短 TTL 缓存：规则匹配是热路径，1.5s 与封禁缓存同档 */
const GROUP_CACHE_TTL_MS = 1_500;

interface CacheEntry {
  groupId: string | null;
  at: number;
}

/**
 * 用户组：管理分组元数据，并提供 deviceKey → userGroupId 的解析。
 * 真实归属来自 Session.userGroupId（由管理员批量迁入），解析失败一律返回 null。
 */
@Injectable()
export class UserGroupService {
  private readonly logger = new Logger(UserGroupService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly prisma: PrismaService) {}

  list(): Promise<UserGroup[]> {
    return this.prisma.userGroup.findMany({ orderBy: { createdAt: 'asc' } });
  }

  async create(name: string): Promise<UserGroup> {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('用户组名称不能为空');
    return this.prisma.userGroup.create({ data: { name: clean } });
  }

  async rename(id: string, name: string): Promise<UserGroup> {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('用户组名称不能为空');
    return this.prisma.userGroup.update({ where: { id }, data: { name: clean } });
  }

  async remove(id: string): Promise<boolean> {
    await this.prisma.$transaction([
      this.prisma.session.updateMany({ where: { userGroupId: id }, data: { userGroupId: null } }),
      this.prisma.userGroup.delete({ where: { id } }),
    ]);
    this.cache.clear();
    return true;
  }

  /** 写操作后清缓存 */
  invalidate(): void {
    this.cache.clear();
  }

  async groupOfDevice(deviceKey: string | null | undefined): Promise<string | null> {
    const key = typeof deviceKey === 'string' ? deviceKey.trim() : '';
    if (!key) return null;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < GROUP_CACHE_TTL_MS) return hit.groupId;
    try {
      const row = await this.prisma.session.findFirst({
        where: { deviceKey: key, userGroupId: { not: null } },
        select: { userGroupId: true },
        orderBy: { lastSeenAt: 'desc' },
      });
      const groupId = row?.userGroupId ?? null;
      if (this.cache.size > 5000) this.cache.clear();
      this.cache.set(key, { groupId, at: Date.now() });
      return groupId;
    } catch (e) {
      this.logger.warn(`解析用户组失败 ${key}: ${String(e)}`);
      return hit?.groupId ?? null;
    }
  }
}
