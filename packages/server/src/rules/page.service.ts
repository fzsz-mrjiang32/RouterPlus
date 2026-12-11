import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService, resolveDataDir } from '../config/app-config.service';
import { inferContentType } from './content-type';

export interface PageFile {
  body: Buffer;
  contentType: string;
}

export interface PageRoute {
  page: Page;
  /** 剥离 routePrefix 后的相对路径（已规整，无前导斜杠） */
  relativePath: string;
}

/**
 * RP++ Pages 服务。
 *
 * 一个 Page 绑定一个 ManagedFolder（通过 folderName），把该文件夹当作静态站点根目录。
 * 请求按 routePrefix 命中后，读取文件夹内对应文件返回；路径做严格防逃逸校验。
 * Pages 与规则一起并入路由：proxy 中间件在匹配站点/规则前后都会询问本服务。
 */
@Injectable()
export class PageService {
  private readonly logger = new Logger(PageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  private assetsDir(): string {
    return path.join(resolveDataDir(), 'rule-assets');
  }

  /** 列出全部页面（含禁用，供管理端） */
  async findAll(): Promise<Page[]> {
    return this.prisma.page.findMany({ orderBy: { name: 'asc' } });
  }

  async findEnabled(): Promise<Page[]> {
    return this.prisma.page.findMany({ where: { enabled: true }, orderBy: { name: 'asc' } });
  }

  async findById(id: string): Promise<Page | null> {
    return this.prisma.page.findUnique({ where: { id } });
  }

  async upsert(input: {
    id?: string;
    name: string;
    folderName: string;
    routePrefix?: string;
    indexFile?: string;
    enabled?: boolean;
    note?: string | null;
  }): Promise<Page> {
    const name = String(input.name ?? '').trim();
    const folderName = String(input.folderName ?? '').trim();
    if (!name || !folderName) throw new BadRequestException('页面名称与文件夹不能为空');
    if (!/^[a-zA-Z0-9_+\-./ ]{1,80}$/.test(name)) throw new BadRequestException('页面名称含非法字符');
    if (!/^[a-zA-Z0-9_\- ]{1,120}$/.test(folderName)) throw new BadRequestException('文件夹名含非法字符');
    const data = {
      name,
      folderName,
      routePrefix: normalizePrefix(input.routePrefix),
      indexFile: String(input.indexFile || 'index.html').trim() || 'index.html',
      enabled: input.enabled !== false,
      note: input.note ?? null,
    };
    if (input.id) {
      return this.prisma.page.update({ where: { id: input.id }, data });
    }
    return this.prisma.page.create({ data });
  }

  async remove(id: string): Promise<void> {
    await this.prisma.page.delete({ where: { id } }).catch(() => undefined);
  }

  /**
   * 找到第一个命中 routePrefix 的启用页面。
   * routePrefix 为空表示根页面（仅当相对路径为空或没有任何更具体前缀命中时使用）。
   */
  async matchRoute(requestPath: string): Promise<PageRoute | null> {
    const clean = `/${String(requestPath ?? '').replace(/^\/+/, '')}`.replace(/\/+$/, '');
    const pages = await this.findEnabled();
    let best: { page: Page; prefix: string } | null = null;
    for (const page of pages) {
      const prefix = normalizePrefix(page.routePrefix);
      if (!prefix) continue;
      if (clean === prefix || clean.startsWith(`${prefix}/`)) {
        if (!best || prefix.length > best.prefix.length) best = { page, prefix };
      }
    }
    if (!best) return null;
    const relative = clean.slice(best.prefix.length).replace(/^\/+/, '');
    return { page: best.page, relativePath: relative };
  }

  /** 安全解析页面文件磁盘路径（防逃逸）；相对路径为空时用 indexFile */
  private resolvePath(page: Page, relativePath: string): string | null {
    const rel = String(relativePath ?? '').replace(/^\/+/, '');
    const target = rel || page.indexFile;
    // 防逃逸：禁止 ..、绝对路径、反斜杠
    if (!target || target.includes('..') || target.startsWith('/') || target.includes('\\')) return null;
    // ManagedFolder 的资产平铺在 rule-assets 目录；这里按 folder + 文件名两级解析。
    // 兼容两种布局：data/rule-assets/<file> 与 data/rule-assets/<folder>/<file>
    const dir = this.assetsDir();
    const candidates = [
      path.join(dir, page.folderName, target),
      path.join(dir, target),
    ];
    const base = path.resolve(dir);
    for (const candidate of candidates) {
      const resolved = path.resolve(candidate);
      if (!resolved.startsWith(base + path.sep)) continue; // 防逃逸
      if (!existsSync(resolved)) continue;
      try {
        if (statSync(resolved).isFile()) return resolved;
      } catch {
        continue;
      }
    }
    return null;
  }

  /** 按页面 + 相对路径安全读取文件（整体读入，适合小文件） */
  resolveFile(page: Page, relativePath: string): PageFile | null {
    const resolved = this.resolvePath(page, relativePath);
    if (!resolved) return null;
    try {
      return { body: readFileSync(resolved), contentType: inferContentType(resolved) };
    } catch {
      return null;
    }
  }

  /**
   * 大文件流式回源：返回磁盘路径与元信息，调用方用 createReadStream().pipe(res)，
   * 不把整个文件读进内存。返回 null 表示未命中。
   */
  resolveFileMeta(page: Page, relativePath: string): { filePath: string; contentType: string; size: number } | null {
    const resolved = this.resolvePath(page, relativePath);
    if (!resolved) return null;
    try {
      return { filePath: resolved, contentType: inferContentType(resolved), size: statSync(resolved).size };
    } catch {
      return null;
    }
  }

  /** 默认上游文件夹（供 proxy fallback 使用） */
  async defaultUpstreamFolder(): Promise<string> {
    const cfg = await this.config.get();
    return cfg.defaultUpstreamFolder ?? '';
  }

  /** 未匹配站点规则（JSON 文本） */
  async unmatchedSiteRule(): Promise<string> {
    const cfg = await this.config.get();
    return cfg.unmatchedSiteRule ?? '';
  }
}

function normalizePrefix(raw: unknown): string {
  let s = String(raw ?? '').trim();
  if (!s || s === '/') return '';
  s = `/${s.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return s;
}
