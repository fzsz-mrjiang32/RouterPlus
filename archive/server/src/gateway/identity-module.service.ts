import { Injectable, Logger } from '@nestjs/common';
import type { IdentityModule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromJsonText } from '../common/json-field';

const BOEYU_FALLBACK: Omit<IdentityModule, 'id' | 'createdAt' | 'updatedAt'> = {
  name: 'boeyu（内置兼容）',
  kind: 'boeyu',
  config: '{}',
  enabled: true,
  note: '站点未绑定模块时的默认行为，保持旧版兼容',
};

export interface ModuleWithScope extends IdentityModule {
  /** 引用该模块的站点 id 列表（作用域反查） */
  siteIds: string[];
}

/**
 * 身份模块注册表。
 * 模块是数据，站点通过 identityModuleId 引用；一个模块可被多个站点共用（多对多作用域）。
 */
@Injectable()
export class IdentityModuleService {
  private readonly logger = new Logger(IdentityModuleService.name);
  private cache: IdentityModule[] = [];
  private cachedAt = 0;
  private static readonly TTL = 1_500;

  constructor(private readonly prisma: PrismaService) {}

  invalidate(): void {
    this.cachedAt = 0;
  }

  async all(): Promise<IdentityModule[]> {
    const now = Date.now();
    if (now - this.cachedAt < IdentityModuleService.TTL) return this.cache;
    this.cache = await this.prisma.identityModule.findMany({ orderBy: { name: 'asc' } });
    this.cachedAt = now;
    return this.cache;
  }

  async enabled(): Promise<IdentityModule[]> {
    return (await this.all()).filter((m) => m.enabled);
  }

  async byId(id: string | null | undefined): Promise<IdentityModule | null> {
    if (!id) return null;
    return (await this.all()).find((m) => m.id === id) ?? null;
  }

  /** 站点生效的模块：绑定的模块 > 内置 boeyu 兼容 */
  async forSite(moduleId: string | null | undefined): Promise<IdentityModule> {
    const mod = await this.byId(moduleId);
    if (mod && mod.enabled) return mod;
    return {
      ...BOEYU_FALLBACK,
      id: '__builtin_boeyu__',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as IdentityModule;
  }

  async listWithScope(): Promise<ModuleWithScope[]> {
    const [mods, sites] = await Promise.all([
      this.prisma.identityModule.findMany({ orderBy: { createdAt: 'asc' } }),
      this.prisma.site.findMany({ select: { id: true, identityModuleId: true } }),
    ]);
    return mods.map((m) => ({
      ...m,
      siteIds: sites.filter((s) => s.identityModuleId === m.id).map((s) => s.id),
    }));
  }

  /** 设置模块作用域（覆盖式）：把选中站点指向本模块，未选中的解除指向 */
  async setScope(moduleId: string, siteIds: string[]): Promise<void> {
    const allSites = await this.prisma.site.findMany({ select: { id: true, identityModuleId: true } });
    const target = new Set(siteIds);
    await this.prisma.$transaction(
      allSites
        .filter((s) => (target.has(s.id) && s.identityModuleId !== moduleId) || (!target.has(s.id) && s.identityModuleId === moduleId))
        .map((s) =>
          this.prisma.site.update({
            where: { id: s.id },
            data: { identityModuleId: target.has(s.id) ? moduleId : null },
          }),
        ),
    );
    this.logger.log(`模块 ${moduleId} 作用域更新为 ${siteIds.length} 个站点`);
  }

  async create(data: {
    name: string;
    kind: string;
    config: string;
    enabled?: boolean;
    note?: string | null;
  }): Promise<IdentityModule> {
    const row = await this.prisma.identityModule.create({
      data: {
        name: data.name,
        kind: data.kind,
        config: normalizeConfig(data.config),
        enabled: data.enabled ?? true,
        note: data.note ?? null,
      },
    });
    this.invalidate();
    return row;
  }

  async update(
    id: string,
    data: { name?: string; kind?: string; config?: string; enabled?: boolean; note?: string | null },
  ): Promise<IdentityModule> {
    const row = await this.prisma.identityModule.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.kind !== undefined ? { kind: data.kind } : {}),
        ...(data.config !== undefined ? { config: normalizeConfig(data.config) } : {}),
        ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
        ...(data.note !== undefined ? { note: data.note } : {}),
      },
    });
    this.invalidate();
    return row;
  }

  async remove(id: string): Promise<boolean> {
    await this.prisma.site.updateMany({ where: { identityModuleId: id }, data: { identityModuleId: null } });
    await this.prisma.identityModule.delete({ where: { id } });
    this.invalidate();
    return true;
  }
}

function normalizeConfig(raw: string | undefined): string {
  const fallback = '{}';
  if (!raw || !raw.trim()) return fallback;
  const parsed = fromJsonText<Record<string, unknown> | null>(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
  return JSON.stringify(parsed);
}
