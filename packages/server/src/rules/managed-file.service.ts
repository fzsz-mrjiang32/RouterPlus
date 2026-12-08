import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { statSync } from 'node:fs';
import path from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { hasControlChar } from '../common/text-guard';
import { AppConfigService } from '../config/app-config.service';
import { AssetService, MAX_ASSET_BYTES } from './asset.service';

/** POST /managed-files/upload 返回 */
export interface ManagedFileUploadResult {
  ok: boolean;
  name: string;
  size: number;
  contentType: string;
}

export interface ManagedFileView {
  id: string;
  assetName: string;
  originalName: string;
  contentType: string;
  size: number;
  uploadedAt: Date;
  note: string | null;
  folderId: string | null;
  /** 上传通道（v0.9.5）：files = 文件管理；ruleAssets = 规则响应资产 */
  scope: string;
  /** 引用它的规则名（含 id），由 Rule.responseFile 反查 */
  referencedBy: string[];
}

export interface ManagedFolderView {
  id: string;
  name: string;
  /** 文件夹内文件数 */
  fileCount: number;
  createdAt: Date;
}

/** 文件权限信息（F11.4 权限信息查看，只读展示） */
export interface ManagedFileStatView {
  /** 字节 */
  size: number;
  /** 八进制权限位，如 '644' */
  mode: string;
  /** 所有者 uid / gid（容器内数字 id） */
  uid: number;
  gid: number;
  createdAt: string;
  modifiedAt: string;
  accessedAt: string;
}

export interface ManagedFileDeleteResult {
  ok: boolean;
  referenced: boolean;
}

/** 文件夹名上限 */
export const FOLDER_NAME_MAX = 64;

/** 上传通道（v0.9.5）：文件管理页 / 规则响应资产。磁盘同目录，仅元数据层区分 */
export type ManagedFileScope = 'files' | 'ruleAssets';

/** 清洗 scope 入参；非法值回落 'files' */
export function normalizeScope(raw: string | null | undefined): ManagedFileScope {
  return raw === 'ruleAssets' ? 'ruleAssets' : 'files';
}

/**
 * 规范化文件夹名：拒绝空名、路径分隔符、控制字符与 . / ..，
 * 防止把「元数据目录名」当文件系统路径用。返回 trim 后的名字。
 */
export function validateFolderName(raw: string): string {
  const name = String(raw ?? '').trim();
  if (!name) {
    throw new BadRequestException({ status: 400, msg: '文件夹名不能为空', data: null });
  }
  if (name.length > FOLDER_NAME_MAX) {
    throw new BadRequestException({ status: 400, msg: `文件夹名过长（上限 ${FOLDER_NAME_MAX} 字符）`, data: null });
  }
  if (/[/\\]/.test(name) || hasControlChar(name) || name === '.' || name === '..') {
    throw new BadRequestException({ status: 400, msg: '文件夹名不能包含路径分隔符或控制字符', data: null });
  }
  return name;
}

/**
 * 规范化文件显示名（重命名用）：只改元数据 originalName，不动磁盘资产名，
 * 因此绝不允许路径分隔符（下载文件名取自 originalName，防 header 注入）。
 */
export function validateDisplayName(raw: string): string {
  const name = String(raw ?? '').trim();
  if (!name) {
    throw new BadRequestException({ status: 400, msg: '文件名不能为空', data: null });
  }
  if (name.length > 255) {
    throw new BadRequestException({ status: 400, msg: '文件名过长（上限 255 字符）', data: null });
  }
  if (/[/\\]/.test(name) || hasControlChar(name)) {
    throw new BadRequestException({ status: 400, msg: '文件名不能包含路径分隔符或控制字符', data: null });
  }
  return name;
}

/**
 * 文件管理元数据服务。
 *
 * 磁盘落点仍复用 AssetService（data/rule-assets，白名单扩展名 + 可配置大小上限），
 * 这里负责 ManagedFile / ManagedFolder 元数据 CRUD、"是否被规则引用"校验
 * 与权限信息查看（F11.4）。
 */
@Injectable()
export class ManagedFileService {
  private readonly config: AppConfigService | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly assets: AssetService,
    // @Optional：单测 / 容器未初始化时退化为默认 2MB 上限
    @Optional() config?: AppConfigService,
  ) {
    this.config = config && typeof config.get === 'function' ? config : null;
  }

  /** 当前生效的上传上限（F11.3）：读 AppConfig，未注入配置时退化为 2MB */
  async uploadLimitBytes(): Promise<number> {
    if (!this.config) return MAX_ASSET_BYTES;
    const c = await this.config.get();
    return Number(c.maxUploadBytes) > 0 ? Number(c.maxUploadBytes) : MAX_ASSET_BYTES;
  }

  /** 上传成功后 upsert 元数据（assetName 唯一，重复上传同一资产只更新时间） */
  async upsert(input: {
    assetName: string;
    originalName: string;
    contentType: string;
    size: number;
    note?: string | null;
    folderId?: string | null;
    scope?: ManagedFileScope;
  }) {
    const original = path.basename(String(input.originalName ?? '')).slice(0, 255) || 'unnamed';
    const data = {
      originalName: original,
      contentType: String(input.contentType ?? '').slice(0, 128) || 'application/octet-stream',
      size: Math.max(0, Math.trunc(Number(input.size) || 0)),
      note: typeof input.note === 'string' ? input.note.trim().slice(0, 500) || null : null,
      folderId: typeof input.folderId === 'string' && input.folderId ? input.folderId : null,
      scope: normalizeScope(input.scope),
    };
    return this.prisma.managedFile.upsert({
      where: { assetName: input.assetName },
      create: { assetName: input.assetName, ...data },
      update: data,
    });
  }

  /** 按资产名取元数据（下载时确定 content-type 与原始文件名） */
  findByName(name: string) {
    return this.prisma.managedFile.findUnique({ where: { assetName: String(name ?? '').trim() } });
  }

  /** 查 Rule.responseFile = assetName 的引用规则名 */
  async referencedBy(assetName: string): Promise<string[]> {
    const rules = await this.prisma.rule.findMany({
      where: { responseFile: assetName },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return rules.map((r) => `${r.name}(${r.id})`);
  }

  /**
   * 列表：每条带引用规则名（folderId 由 Prisma 带出，前端按文件夹过滤）。
   * v0.9.5：scope = 'files' | 'ruleAssets' | 'all'（缺省 all，兼容旧调用方）。
   * 仅浏览层过滤——磁盘同一目录，现有文件不迁移不移动。
   */
  async list(scope?: 'files' | 'ruleAssets' | 'all'): Promise<ManagedFileView[]> {
    const files = await this.prisma.managedFile.findMany({ orderBy: { uploadedAt: 'desc' } });
    const wanted = !scope || scope === 'all' ? null : scope;
    return Promise.all(
      files
        .filter((file) => (wanted === null ? true : normalizeScope(file.scope) === wanted))
        .map(async (file) => ({
          id: file.id,
          assetName: file.assetName,
          originalName: file.originalName,
          contentType: file.contentType,
          size: file.size,
          uploadedAt: file.uploadedAt,
          note: file.note,
          folderId: file.folderId ?? null,
          scope: normalizeScope(file.scope),
          referencedBy: await this.referencedBy(file.assetName),
        })),
    );
  }

  /* ---------------------------- 文件夹（F11.4-①） ---------------------------- */

  /** 文件夹列表（单层），附文件数 */
  async listFolders(): Promise<ManagedFolderView[]> {
    const folders = await this.prisma.managedFolder.findMany({ orderBy: { createdAt: 'asc' } });
    const groups = await this.prisma.managedFile.groupBy({
      by: ['folderId'],
      _count: { folderId: true },
    });
    const countOf = new Map(groups.map((g) => [g.folderId, g._count.folderId]));
    return folders.map((f) => ({
      id: f.id,
      name: f.name,
      fileCount: countOf.get(f.id) ?? 0,
      createdAt: f.createdAt,
    }));
  }

  /** 新建文件夹；重名返回 409 */
  async createFolder(rawName: string): Promise<ManagedFolderView> {
    const name = validateFolderName(rawName);
    const existing = await this.prisma.managedFolder.findUnique({ where: { name } });
    if (existing) {
      throw new ConflictException({ status: 409, msg: `文件夹「${name}」已存在`, data: null });
    }
    const created = await this.prisma.managedFolder.create({ data: { name } });
    return { id: created.id, name: created.name, fileCount: 0, createdAt: created.createdAt };
  }

  /* ---------------------------- 上传（F11.3 配置化上限） ---------------------------- */

  /**
   * 上传：读取 AppConfig.maxUploadBytes 校验（超限抛 413，由前端引导去设置调整），
   * 复用 AssetService 写盘（白名单扩展名 / 防路径逃逸沿用）并落元数据。
   */
  async upload(
    filename: string,
    base64: string,
    folderId?: string | null,
    scope?: ManagedFileScope,
  ): Promise<ManagedFileUploadResult> {
    const limit = await this.uploadLimitBytes();
    // 文件夹必须存在：防止前端传错 id 后文件静默落根目录
    const folder = typeof folderId === 'string' && folderId
      ? await this.prisma.managedFolder.findUnique({ where: { id: folderId } })
      : null;
    if (folderId && !folder) {
      throw new NotFoundException({ status: 404, msg: '目标文件夹不存在', data: null });
    }

    const payload = typeof base64 === 'string' ? base64.trim() : '';
    const comma = payload.indexOf(',');
    const bare = /^data:[^,]*;base64,/i.test(payload) && comma > 0 ? payload.slice(comma + 1) : payload;
    // base64 ≈ 4 字符 3 字节；先做粗判（免解码整个大文件），精确校验在 AssetService
    const approxBytes = Math.floor((bare.length * 3) / 4);
    if (approxBytes > limit) {
      throw new PayloadTooLargeException({
        status: 413,
        msg: `文件超过大小限制 ${Math.round(limit / (1024 * 1024))} MB`,
        data: { maxUploadBytes: limit },
      });
    }

    const saved = await this.assets.save(filename, bare, limit);
    await this.upsert({
      assetName: saved.name,
      originalName: filename,
      contentType: saved.contentType,
      size: saved.size,
      folderId: folder ? folder.id : null,
      scope,
    });
    return { ok: true, name: saved.name, size: saved.size, contentType: saved.contentType };
  }

  /* ---------------------------- 重命名（F11.4-⑤） ---------------------------- */

  /** 重命名：只改元数据 originalName（磁盘资产名不变，规则引用不受影响） */
  async rename(assetName: string, rawName: string): Promise<{ ok: boolean }> {
    const clean = String(assetName ?? '').trim();
    const meta = await this.findByName(clean);
    if (!meta) {
      throw new NotFoundException({ status: 404, msg: '文件不存在', data: null });
    }
    const next = validateDisplayName(rawName);
    await this.prisma.managedFile.update({ where: { assetName: clean }, data: { originalName: next } });
    return { ok: true };
  }

  /* ---------------------------- 权限信息查看（F11.4-⑥） ---------------------------- */

  /** 只读权限信息：所有者 uid/gid、权限位、大小与时间；文件不存在返回 null */
  statFor(assetName: string): ManagedFileStatView | null {
    const full = this.assets.resolveAsset(String(assetName ?? '').trim());
    if (!full) return null;
    let st;
    try {
      st = statSync(full);
    } catch {
      return null;
    }
    return {
      size: st.size,
      // 八进制权限位（如 644 / 600），跨平台只取 rwx 三组
      mode: (st.mode & 0o777).toString(8).padStart(3, '0'),
      uid: st.uid,
      gid: st.gid,
      createdAt: st.birthtime.toISOString(),
      modifiedAt: st.mtime.toISOString(),
      accessedAt: st.atime.toISOString(),
    };
  }

  /* ---------------------------- 删除 / 读取（既有链路） ---------------------------- */

  /** 删除：被引用则 FORBIDDEN（列出引用规则），未引用才删元数据与磁盘文件 */
  async remove(name: string): Promise<ManagedFileDeleteResult> {
    const assetName = String(name ?? '').trim();
    const refs = await this.referencedBy(assetName);
    if (refs.length > 0) {
      throw new ForbiddenException({
        status: 403,
        msg: `文件被 ${refs.length} 条规则引用，无法删除`,
        data: { referencedBy: refs },
      });
    }
    await this.prisma.managedFile.deleteMany({ where: { assetName } });
    this.assets.remove(assetName);
    return { ok: true, referenced: false };
  }

  /** 预览/下载：读回原始字节 */
  read(name: string): Buffer | null {
    return this.assets.read(name);
  }
}
