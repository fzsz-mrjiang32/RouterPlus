import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Site } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { EngineService } from '../engine/engine.service';
import { normalizeHost, hostMatches } from '../common/route';

export type SiteMatch = 'host' | 'wildcard' | 'fallback';

export interface ResolvedSite {
  site: Site;
  matchedBy: SiteMatch;
}

/** 一个站点在某个物理端口上的形态（同一站点可同时出现在 80 与 443） */
export interface SitePortBinding {
  port: number;
  tls: boolean;
  /** v0.10.0：该端口（HTTPS）选用的证书 id；空=用站点默认证书 */
  certificateId?: string | null;
}

/** 解析 v0.10.0 多端口绑定 JSON；非法数据回退空数组（由调用方再回退旧字段） */
export function parsePortBindings(raw: string | null | undefined): SitePortBinding[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  try {
    const arr = JSON.parse(text) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({
        port: Number(x.port),
        tls: !!x.tls,
        certificateId: typeof x.certificateId === 'string' && x.certificateId ? x.certificateId : null,
      }))
      .filter((b) => Number.isInteger(b.port) && b.port >= 1 && b.port <= 65535);
  } catch {
    return [];
  }
}

/** 去掉首尾斜杠，空串表示根 */
export function trimSlashes(p: string): string {
  return String(p ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
}

/** 规范化用户填写的路径前缀：保证以 / 开头、不以 / 结尾，空串原样 */
export function normalizePrefix(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '/') return '';
  return '/' + trimSlashes(s);
}

/**
 * 站点实际监听的端口。
 * - both：HTTP 走 listenPort（明文）+ HTTPS 走 tlsPort（TLS）
 * - http / https：只监听其中一个
 * - legacy：老数据只监听 listenPort，是否 TLS 看 tls 字段
 */
export function sitePortBindings(site: Site): SitePortBinding[] {
  // v0.10.0：优先用多端口绑定（UI 新口径）；空/非法时回退旧字段，兼容存量站点
  const bound = parsePortBindings((site as Site & { portBindings?: string }).portBindings);
  if (bound.length > 0) return bound;
  switch (site.protocols) {
    case 'both':
      return [
        { port: site.listenPort, tls: false },
        { port: site.tlsPort, tls: true },
      ];
    case 'http':
      return [{ port: site.listenPort, tls: false }];
    case 'https':
      return [{ port: site.tlsPort, tls: true }];
    default:
      return [{ port: site.listenPort, tls: site.tls }];
  }
}

/** 该站点是否会以 TLS 形态出现在这个端口上 */
export function siteUsesTlsOn(site: Site, port: number): boolean {
  return sitePortBindings(site).some((b) => b.port === port && b.tls);
}

/** 入站路径是否落在该站点的 sourcePath 下 */
export function pathMatchesSite(site: Site, path: string): boolean {
  const prefix = normalizePrefix(site.sourcePath);
  if (!prefix) return true;
  const p = '/' + trimSlashes(path);
  return p === prefix || p.startsWith(prefix + '/');
}

/**
 * 计算转发到上游的路径：
 * /fzsz/a/b + sourcePath=/fzsz + targetPath=/boeyuLogs  ->  /boeyuLogs/a/b
 */
export function upstreamPathFor(site: Site, path: string): string {
  const prefix = normalizePrefix(site.sourcePath);
  const target = normalizePrefix(site.targetPath);
  let rest = '/' + trimSlashes(path);
  // 只在目录边界上剥离：/fzsz 不能把 /fzsz2 削成 /2
  if (prefix && (rest === prefix || rest.startsWith(prefix + '/'))) {
    rest = rest.slice(prefix.length) || '/';
  }
  if (!rest.startsWith('/')) rest = '/' + rest;
  if (!target) return rest;
  return rest === '/' ? target + '/' : target + rest;
}

/**
 * 站点匹配口径的 host 工具统一收敛到 common/route.ts。
 * 这里保留 re-export，避免 TLS/解析器等既有 import 路径失效。
 */
export { normalizeHost, hostMatches };

/**
 * 站点注册表：内存快照 1.5s，写操作立即失效。
 * 代理内核每个请求都会调用 resolve()，必须足够便宜（纯内存匹配）。
 */
@Injectable()
export class SiteService {
  private readonly logger = new Logger(SiteService.name);
  private cache: Site[] = [];
  private cachedAt = 0;
  private static readonly TTL = 1_500;
  /** 站点变更后的 engine 同步去抖定时器（合并连续编辑） */
  private engineSyncTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    /** v2.0.0-a3：站点写操作后自动把站点路由推给 engine（Optional，兼容按位构造单测）。 */
    @Optional() private readonly engine?: EngineService,
  ) {}

  invalidate(): void {
    this.cachedAt = 0;
    this.scheduleEngineSync();
  }

  /** 站点变更 → 300ms 去抖后下发站点路由（仅当非 nest 档位启用 engine）。 */
  private scheduleEngineSync(): void {
    if (!this.engine || this.engineSyncTimer) return;
    this.engineSyncTimer = setTimeout(() => {
      this.engineSyncTimer = null;
      void this.engine!
        .isEnabled()
        .then((on) => (on ? this.engine!.syncSites() : undefined))
        .catch(() => undefined);
    }, 300);
    this.engineSyncTimer.unref?.();
  }

  async enabledSites(): Promise<Site[]> {
    const now = Date.now();
    if (now - this.cachedAt < SiteService.TTL) return this.cache;
    this.cache = await this.prisma.site.findMany({
      where: { enabled: true },
      orderBy: [{ orderNo: 'asc' }, { createdAt: 'asc' }],
    });
    this.cachedAt = now;
    return this.cache;
  }

  /** 该端口上所有站点（含禁用，供后台展示） */
  listAll(): Promise<Site[]> {
    return this.prisma.site.findMany({ orderBy: [{ orderNo: 'asc' }, { createdAt: 'asc' }] });
  }

  /**
   * 按 端口 + Host + 路径前缀 解析站点：
   * 1) 精确域名  2) 通配域名  3) 该端口的兜底站点（serverNames 为空）
   * 同一优先级内，sourcePath 更长（更具体）的站点优先，保证
   * a.com/fzsz 与 a.com/other 能共存，且 /fzsz 不会被 / 的站点抢走。
   */
  async resolve(port: number, rawHost: string | undefined | null, rawPath = '/'): Promise<ResolvedSite | null> {
    const host = normalizeHost(rawHost);
    const sites = (await this.enabledSites())
      .filter((s) => sitePortBindings(s).some((b) => b.port === port))
      .filter((s) => pathMatchesSite(s, rawPath));
    if (sites.length === 0) return null;

    const bySpecificity = (a: Site, b: Site): number =>
      normalizePrefix(b.sourcePath).length - normalizePrefix(a.sourcePath).length;

    const exact = sites
      .filter((s) => splitNames(s.serverNames).some((n) => !n.startsWith('*') && !n.startsWith('.') && n === host))
      .sort(bySpecificity);
    if (exact[0]) return { site: exact[0], matchedBy: 'host' };

    const wild = sites
      .filter((s) => splitNames(s.serverNames).some((n) => (n.startsWith('*') || n.startsWith('.')) && hostMatches(n, host)))
      .sort(bySpecificity);
    if (wild[0]) return { site: wild[0], matchedBy: 'wildcard' };

    const fallback = sites.filter((s) => splitNames(s.serverNames).length === 0).sort(bySpecificity);
    if (fallback[0]) return { site: fallback[0], matchedBy: 'fallback' };
    return null;
  }

  /** 需要由 ListenerManager 监听的端口集合（含 both 模式的两个端口） */
  async listenPorts(): Promise<number[]> {
    const sites = await this.enabledSites();
    const ports = new Set<number>();
    for (const s of sites) for (const b of sitePortBindings(s)) ports.add(b.port);
    return [...ports].filter((p) => Number.isInteger(p) && p > 0).sort((a, b) => a - b);
  }

  /** port -> 会出现在该端口上的站点（顺序稳定，供 ListenerManager 分组） */
  async bindingsByPort(): Promise<Map<number, { site: Site; tls: boolean }[]>> {
    const map = new Map<number, { site: Site; tls: boolean }[]>();
    for (const site of await this.enabledSites()) {
      for (const b of sitePortBindings(site)) {
        const list = map.get(b.port) ?? [];
        list.push({ site, tls: b.tls });
        map.set(b.port, list);
      }
    }
    return map;
  }

  async findById(id: string): Promise<Site | null> {
    return this.prisma.site.findUnique({ where: { id } });
  }

  async create(data: Parameters<typeof this.prisma.site.create>[0]['data']): Promise<Site> {
    const site = await this.prisma.site.create({ data });
    this.invalidate();
    return site;
  }

  async update(id: string, data: Parameters<typeof this.prisma.site.update>[0]['data']): Promise<Site> {
    const site = await this.prisma.site.update({ where: { id }, data });
    this.invalidate();
    return site;
  }

  async remove(id: string): Promise<boolean> {
    await this.prisma.site.delete({ where: { id } });
    this.invalidate();
    return true;
  }

  async toggle(id: string, enabled: boolean): Promise<Site> {
    const site = await this.prisma.site.update({ where: { id }, data: { enabled } });
    this.invalidate();
    return site;
  }
}

export function splitNames(raw: string | null | undefined): string[] {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** 站点展示用的外部地址，如 https://hello.example.com（both 模式会给出 http/https 两条） */
export function sitePublicUrls(site: Site): string[] {
  const names = splitNames(site.serverNames);
  const prefix = normalizePrefix(site.sourcePath);
  const urls: string[] = [];
  const push = (scheme: 'http' | 'https', port: number): void => {
    const defaultPort = scheme === 'https' ? 443 : 80;
    const suffix = port === defaultPort ? '' : `:${port}`;
    const hosts = names.length === 0 ? ['<任意域名>'] : names;
    for (const n of hosts) urls.push(`${scheme}://${n}${suffix}${prefix}`);
  };
  switch (site.protocols) {
    case 'both':
      push('http', site.listenPort);
      push('https', site.tlsPort);
      break;
    case 'https':
      push('https', site.tlsPort);
      break;
    case 'http':
      push('http', site.listenPort);
      break;
    default:
      push(site.tls ? 'https' : 'http', site.listenPort);
  }
  return urls;
}

/**
 * 站点上游 origin（不带路径）。
 * 转发时路径由 upstreamPathFor() 单独拼接——之前把 targetPath 塞进 base，
 * 再用 new URL('/abs', base) 会被绝对路径整段替换掉，导致上游目录永远不生效。
 */
export function siteUpstreamBase(site: Site): string {
  return `${site.targetScheme}://${site.targetHost}:${site.targetPort}`;
}

/** 展示用：origin + targetPath，并且带上入站前缀，便于一眼看出映射关系 */
export function siteUpstreamDisplay(site: Site): string {
  const target = normalizePrefix(site.targetPath);
  const defaultPort = site.targetScheme === 'https' ? 443 : 80;
  const port = site.targetPort === defaultPort ? '' : `:${site.targetPort}`;
  return `${site.targetScheme}://${site.targetHost}${port}${target || '/'}`;
}
