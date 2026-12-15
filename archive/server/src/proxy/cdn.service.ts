import { Injectable } from '@nestjs/common';
import type { CacheRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ResponseCache,
  MAX_CACHE_ENTRIES,
  MAX_CACHE_BODY_BYTES,
  type CacheEntry,
  type CacheStats,
} from './response-cache';
import {
  buildPolicyCacheKey,
  normalizeQueryMode,
  normalizeVaryMode,
  type CacheKeyPolicy,
} from './cache-key';

export interface CacheRuleInput {
  id?: string;
  siteId?: string | null;
  pathPrefix?: string;
  enabled?: boolean;
  ttlSeconds?: number;
  queryMode?: string;
  queryAllow?: string;
  /** 二期：Vary 策略 strict | accept-language */
  varyMode?: string;
  /** 二期：过期后仍可命中的宽限期（秒），0 = 关闭 */
  staleSeconds?: number;
  priority?: number;
}

/** 解析后的规则匹配结果 */
export interface MatchedCachePolicy {
  policy: CacheKeyPolicy;
  ttlSeconds: number;
  /** 二期：stale-while-revalidate 宽限期（秒），0 = 关闭 */
  staleSeconds: number;
  matchedRuleId: string | null;
}

/** 容量环境变量：非法/非正数回退默认值 */
function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * CDN 服务（一期）。
 * - CacheRule CRUD 落库；
 * - 进程内缓存实例（容量可配：CDN_MAX_ENTRIES / CDN_MAX_BODY_BYTES）；
 * - 规则匹配：同一请求取 priority 最大者，未命中回退站点级默认；
 * - 手动清除：按 URL / 站点 / 全量。
 * 安全底线（凭证请求不缓存）由调用方 proxy 中间件保证，这里不放宽。
 */
@Injectable()
export class CdnService {
  readonly cache: ResponseCache;
  readonly maxBodyBytes = envInt('CDN_MAX_BODY_BYTES', MAX_CACHE_BODY_BYTES);
  /** 规则内存缓存：热路径不查库；所有变更经本服务并失效缓存 */
  private rulesCache: CacheRule[] | null = null;

  constructor(private readonly prisma: PrismaService) {
    this.cache = new ResponseCache(envInt('CDN_MAX_ENTRIES', MAX_CACHE_ENTRIES));
  }

  private async rules(): Promise<CacheRule[]> {
    if (!this.rulesCache) {
      this.rulesCache = await this.prisma.cacheRule.findMany({ orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }] });
    }
    return this.rulesCache;
  }

  /* ---------------- 规则 CRUD ---------------- */
  async listRules(): Promise<CacheRule[]> {
    return this.rules();
  }

  async saveRule(input: CacheRuleInput): Promise<CacheRule> {
    const ttl = Math.max(1, Math.min(86400, Number(input.ttlSeconds) || 60));
    const data = {
      siteId: input.siteId?.trim() || null,
      pathPrefix: input.pathPrefix?.trim() || '/',
      enabled: input.enabled !== false,
      ttlSeconds: ttl,
      queryMode: normalizeQueryMode(input.queryMode),
      queryAllow: String(input.queryAllow ?? ''),
      varyMode: normalizeVaryMode(input.varyMode),
      staleSeconds: Math.max(0, Math.min(3600, Number(input.staleSeconds) || 0)),
      priority: Number.isFinite(input.priority) ? Number(input.priority) : 0,
    };
    const row = input.id
      ? await this.prisma.cacheRule.update({ where: { id: input.id }, data })
      : await this.prisma.cacheRule.create({ data });
    this.rulesCache = null;
    return row;
  }

  async deleteRule(id: string): Promise<void> {
    await this.prisma.cacheRule.delete({ where: { id } });
    this.rulesCache = null;
  }

  /**
   * 匹配规则：只对已进入缓存流程（站点级 cacheEnabled 或全局规则开启）的请求调用。
   * 命中多条取 priority 最大者；siteId 限定该站点 + 全局规则（siteId=null）。
   */
  async matchPolicy(siteId: string | null, pathOnly: string): Promise<MatchedCachePolicy | null> {
    const rules = await this.rules();
    const candidates = rules.filter((r) => {
      if (!r.enabled) return false;
      if (r.siteId !== null && r.siteId !== siteId) return false;
      return pathOnly.startsWith(r.pathPrefix || '/');
    });
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.priority - a.priority);
    const best = candidates[0];
    return {
      policy: {
        queryMode: normalizeQueryMode(best.queryMode),
        queryAllow: best.queryAllow,
        varyMode: normalizeVaryMode(best.varyMode),
      },
      ttlSeconds: best.ttlSeconds,
      staleSeconds: Math.max(0, best.staleSeconds ?? 0),
      matchedRuleId: best.id,
    };
  }

  /** 构造缓存键：有匹配规则用策略化键，否则回退站点级完整 URL 键 */
  cacheKey(
    siteId: string | null,
    method: string,
    fullUrl: string,
    pathOnly: string,
    searchParams: string,
    matched: MatchedCachePolicy | null,
    acceptLanguage = '',
  ): string {
    if (!matched) {
      const site = siteId && siteId.trim() ? siteId.trim() : 'default';
      return `${site}|${String(method ?? 'GET').toUpperCase()}|${fullUrl}`;
    }
    return buildPolicyCacheKey(siteId, method, pathOnly, searchParams, {
      ...matched.policy,
      acceptLanguage,
    });
  }

  /* ---------------- 统计与清除 ---------------- */
  stats(): CacheStats {
    return this.cache.stats();
  }

  listEntries(limit = 100) {
    return this.cache.list(limit);
  }

  /** 按 URL 清除：URL 位于缓存键尾部，用子串匹配（含完整 URL 或路径片段） */
  purgeUrl(url: string): number {
    return this.cache.purgeByContains(url);
  }

  /** 按站点清除：键前缀为 siteId| */
  purgeSite(siteId: string): number {
    return this.cache.purgeByPrefix(`${siteId}|`);
  }

  purgeAll(): void {
    this.cache.clear();
  }

  /** 供 proxy 写入的统一入口（带站点标记）；staleSeconds 为二期宽限期 */
  setEntry(entry: CacheEntry, ttlSeconds: number, staleSeconds = 0): void {
    this.cache.set({ ...entry, siteId: entry.siteId ?? null }, ttlSeconds, staleSeconds);
  }
}
