import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { contentDisposition } from '../common/content-disposition';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import {
  ManagedFileService,
  normalizeScope,
  type ManagedFileDeleteResult,
  type ManagedFileStatView,
  type ManagedFolderView,
} from './managed-file.service';

export interface UploadManagedFileBody {
  filename?: string;
  base64?: string;
  /** 目标文件夹（F11.4）；缺省 = 根目录 */
  folderId?: string;
  /** 上传通道（v0.9.5）：files = 文件管理；ruleAssets = 规则上传位置；缺省 files */
  scope?: string;
}

export interface RenameManagedFileBody {
  name?: string;
}

export interface CreateFolderBody {
  name?: string;
}

/**
 * 文件管理 REST 入口（控制台前缀默认 /_console）。
 * 上传/下载都走 authFetch（HMAC 签名 + cookie），由 JwtAuthGuard 兜底鉴权。
 *
 * v0.9.1（F11.3/F11.4）新增：文件夹（新建/列表）、重命名、权限信息查看、
 * 上传大小上限走 AppConfig.maxUploadBytes（超限 413，前端引导去设置调整）。
 * 说明：沿用 REST 链路而非 GraphQL mutation，与既有上传/删除/审计/HMAC 校验保持同一通道。
 */
@Controller('managed-files')
@UseGuards(JwtAuthGuard)
export class ManagedFileController {
  constructor(
    private readonly files: ManagedFileService,
    private readonly audit: AuditService,
  ) {}

  /**
   * 列表：元数据（含 folderId / scope）+ 引用它的规则名。
   * v0.9.5：?scope=files|ruleAssets 浏览层过滤；缺省返回全部（兼容旧调用方）。
   */
  @Get()
  async list(@Query('scope') scope?: string): Promise<unknown[]> {
    const wanted = scope && scope !== 'all' ? normalizeScope(scope) : 'all';
    return this.files.list(wanted);
  }

  /** 文件夹列表（单层，附文件数） */
  @Get('folders')
  async listFolders(): Promise<ManagedFolderView[]> {
    return this.files.listFolders();
  }

  /** 新建文件夹；重名 409，写 file.createFolder 审计 */
  @Post('folders')
  async createFolder(@Body() body: CreateFolderBody, @Req() req: Request): Promise<ManagedFolderView> {
    const folder = await this.files.createFolder(body?.name ?? '');
    await this.audit.record({
      action: 'file.createFolder',
      ...auditMeta({ req }),
      target: folder.name,
      detail: { name: folder.name },
    });
    return folder;
  }

  /** 上传：复用 AssetService 白名单 + AppConfig 上限校验，成功后落元数据（scope 决定浏览层归属） */
  @Post('upload')
  async upload(@Body() body: UploadManagedFileBody): Promise<unknown> {
    return this.files.upload(body?.filename ?? '', body?.base64 ?? '', body?.folderId ?? null, normalizeScope(body?.scope));
  }

  /** 下载/预览：inline=1 时用 content-disposition:inline，便于浏览器内联展示 */
  @Get(':name/download')
  async download(
    @Param('name') name: string,
    @Query('inline') inline: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const meta = await this.files.findByName(name);
    const buf = this.files.read(name);
    if (!meta || !buf) {
      res.status(404).json({ ok: false, msg: '文件不存在' });
      return;
    }
    res.setHeader('content-type', meta.contentType || 'application/octet-stream');
    // v2.0.0-a14 修复：非 ASCII 文件名（如"口令.html"）直接写 filename 会抛
    // ERR_INVALID_CHAR → 下载/预览 500。统一走 RFC 5987 编码工具。
    res.setHeader('content-disposition', contentDisposition(meta.originalName, inline === '1'));
    res.setHeader('content-length', String(buf.length));
    res.end(buf);
  }

  /** 权限信息查看（F11.4-⑥）：所有者 / 权限位 / 大小 / 时间，只读 */
  @Get(':name/stat')
  async stat(@Param('name') name: string): Promise<ManagedFileStatView> {
    const stat = this.files.statFor(name);
    if (!stat) {
      // 与 download 的 404 口径一致
      throw new NotFoundException({ status: 404, msg: '文件不存在', data: null });
    }
    return stat;
  }

  /** 重命名（F11.4-⑤）：只改显示名，不动磁盘资产名；写 file.rename 审计 */
  @Patch(':name/rename')
  async rename(
    @Param('name') name: string,
    @Body() body: RenameManagedFileBody,
    @Req() req: Request,
  ): Promise<{ ok: boolean }> {
    const result = await this.files.rename(name, body?.name ?? '');
    await this.audit.record({
      action: 'file.rename',
      ...auditMeta({ req }),
      target: name,
      detail: { from: name, to: String(body?.name ?? '').trim() },
    });
    return result;
  }

  /** 删除：被规则引用时返回 FORBIDDEN（由 ApiError 透出引用规则名）；成功写 file.delete 审计 */
  @Delete(':name')
  async remove(@Param('name') name: string, @Req() req: Request): Promise<ManagedFileDeleteResult> {
    const result = await this.files.remove(name);
    await this.audit.record({
      action: 'file.delete',
      ...auditMeta({ req }),
      target: name,
      detail: { assetName: name, referencedBy: [] },
    });
    return result;
  }
}
