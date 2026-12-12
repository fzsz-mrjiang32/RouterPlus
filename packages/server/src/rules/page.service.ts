import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService, resolveDataDir } from '../config/app-config.service';
import { inferContentType } from './content-type';
import { hostListMatches, isValidHostPattern, parseBindingRoute, splitHostPatterns } from '../common/route';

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

  /** 数据面热路径缓存：Pages 是低频写配置，路由匹配每请求都做，避免每请求一次全表查询。 */
  private enabledCache: Page[] | null = null;
  private enabledAt = 0;
  private enabledLoading: Promise<Page[]> | null = null;
  private static readonly TTL_MS = 1_500;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  private invalidateEnabled(): void {
    this.enabledCache = null;
    this.enabledAt = 0;
  }

  private async cachedEnabled(): Promise<Page[]> {
    const now = Date.now();
    if (this.enabledCache && now - this.enabledAt < PageService.TTL_MS) return this.enabledCache;
    if (!this.enabledLoading) {
      this.enabledLoading = this.prisma.page
        .findMany({ where: { enabled: true }, orderBy: { name: 'asc' } })
        .then((rows) => {
          this.enabledCache = rows;
          this.enabledAt = Date.now();
          return rows;
        })
        .catch(() => this.enabledCache ?? [])
        .finally(() => {
          this.enabledLoading = null;
        });
    }
    return this.enabledLoading;
  }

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
    /** 绑定主机（逗号分隔，支持 *.example.com）；空=不限主机 */
    hosts?: string;
    indexFile?: string;
    enabled?: boolean;
    note?: string | null;
  }): Promise<Page> {
    const name = String(input.name ?? '').trim();
    const folderName = String(input.folderName ?? '').trim();
    if (!name || !folderName) throw new BadRequestException('页面名称与文件夹不能为空');
    if (!/^[a-zA-Z0-9_+\-./ ]{1,80}$/.test(name)) throw new BadRequestException('页面名称含非法字符');
    if (!/^[a-zA-Z0-9_\- ]{1,120}$/.test(folderName)) throw new BadRequestException('文件夹名含非法字符');

    // v2.0.0-a2：前缀输入兼容 Cloudflare 风格 `example.com/docs`；
    // 显式 hosts 优先，未填时从 routePrefix 文本里解析出的主机回填。
    const parsed = parseBindingRoute(input.routePrefix);
    const hosts = this.normalizeHosts(input.hosts ?? '') || parsed.hosts.join(',');

    const data = {
      name,
      folderName,
      routePrefix: normalizePrefix(parsed.path || ''),
      hosts,
      indexFile: String(input.indexFile || 'index.html').trim() || 'index.html',
      enabled: input.enabled !== false,
      note: input.note ?? null,
    };
    const saved = input.id
      ? await this.prisma.page.update({ where: { id: input.id }, data })
      : await this.prisma.page.create({ data });
    this.invalidateEnabled();
    return saved;
  }

  /** 校验并归一化 hosts；非法项直接报错 */
  private normalizeHosts(raw: string): string {
    const list = splitHostPatterns(raw);
    if (list.length > 32) throw new BadRequestException('hosts 最多 32 项');
    for (const h of list) {
      if (!isValidHostPattern(h)) throw new BadRequestException(`hosts 含非法主机名: ${h}`);
    }
    return list.join(',');
  }

  async remove(id: string): Promise<void> {
    await this.prisma.page.delete({ where: { id } }).catch(() => undefined);
    this.invalidateEnabled();
  }

  /**
   * 找到第一个命中「主机 + routePrefix」的启用页面。
   * routePrefix 为空表示不参与前缀匹配（不是「根路径兜底」）；hosts 为空表示不限主机。
   *
   * 兼容旧签名 `matchRoute(path)`：只传一个参数时按「不限主机」处理。
   * 多页面命中时取最长前缀（更具体），同长度按 name 升序（cachedEnabled 已排序）。
   */
  async matchRoute(hostOrPath: string, maybePath?: string): Promise<PageRoute | null> {
    const requestPath = maybePath === undefined ? hostOrPath : maybePath;
    const requestHost = maybePath === undefined ? '' : hostOrPath;
    const clean = `/${String(requestPath ?? '').replace(/^\/+/, '')}`.replace(/\/+$/, '');
    const pages = await this.cachedEnabled();
    let best: { page: Page; prefix: string } | null = null;
    for (const page of pages) {
      if (!hostListMatches(splitHostPatterns(page.hosts), requestHost)) continue;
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
