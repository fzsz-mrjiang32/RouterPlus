/**
 * 站点级响应缓存（进程内 LRU）。
 *
 * 设计取舍：
 * - 只在 GET + 200 + 无 set-cookie + 非流式 content-type + body ≤ 512KB 时缓存，
 *   保证不会把「带登录态」或「无限流」的响应错误地复用给别的客户端。
 * - 键 = 站点 id + method + 完整 URL，避免同名路径在不同站点间串味。
 * - 上限 200 条，超限淘汰最久未使用的条目（Map 迭代顺序即插入顺序）。
 *
 * v0.11.8 安全加固（分支 fix/safe-response-cache）：
 * 旧实现只看「GET + 200 + 无 set-cookie」，漏掉三类会串号的场景：
 *   1. 鉴权走 header 的接口（`Authorization: Bearer …`）上游不会回 set-cookie，
 *      于是用户 A 的 200 JSON 会被缓存后发给用户 B —— 这是越权，不是命中率问题；
 *   2. 响应带 `Vary`（Accept-Encoding / Accept-Language / X-Device …）时变体被忽略；
 *   3. 请求侧 `Cache-Control: no-store / no-cache`、`Pragma: no-cache` 被无视，
 *      用户强制刷新也拿到缓存。
 * 现在三者都在入口拦掉：**带凭证的请求一律不进缓存**（读写都不进）。
 */
import { varyIsAcceptLanguageOnly, type VaryMode } from './cache-key';

/** 单个条目允许缓存的最大 body（512KB） */
export const MAX_CACHE_BODY_BYTES = 512 * 1024;

/** 缓存条目上限 */
export const MAX_CACHE_ENTRIES = 200;

/** 可被缓存的 content-type 排除项（流式响应永远不缓存） */
const STREAM_CONTENT_TYPE = /(?:event-stream|octet-stream|stream)/i;

export interface CacheEntry {
  key: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** 写入时间（ms） */
  storedAt: number;
  /** 过期时间（ms） */
  expiresAt: number;
  /** CDN 一期：所属站点（用于按站点清除/统计） */
  siteId?: string | null;
  /** CDN 一期：命中次数（仅统计，不影响缓存判定） */
  hitCount?: number;
  /** CDN 一期：最近命中时间（ms） */
  lastHitAt?: number;
  /** CDN 二期：宽限期截止时间（ms）。> expiresAt 时表示过期后仍可回 stale */
  staleUntil?: number;
  /** CDN 二期：本次返回是否为 stale 命中（由 get() 标记，不落库） */
  stale?: boolean;
}

/** CDN 缓存聚合统计（仅内存，不落库） */
export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  currentEntries: number;
  currentBytes: number;
  /** CDN 二期：过期但仍在宽限期内被命中的次数（stale-while-revalidate） */
  staleHits: number;
}

/**
 * 构造缓存键。
 * 站点 id 为空（走默认上游）时用 'default'，与站点缓存互不干扰。
 */
export function buildCacheKey(siteId: string | null | undefined, method: string, url: string): string {
  const site = siteId && siteId.trim() ? siteId.trim() : 'default';
  const m = String(method ?? 'GET').toUpperCase();
  return `${site}|${m}|${String(url ?? '')}`;
}

/** 大小写不敏感地取响应头（同名头取第一个） */
export function headerOf(headers: Record<string, unknown>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : '';
    if (value === undefined || value === null) return null;
    return String(value);
  }
  return null;
}

/** 请求是否携带凭证（带凭证一律不进缓存：宁可少命中，不可串号） */
export function hasCredentials(headers: Record<string, unknown>): boolean {
  for (const name of ['authorization', 'cookie', 'proxy-authorization']) {
    const value = headerOf(headers, name);
    if (value !== null && value.trim() !== '') return true;
  }
  return false;
}

/** 请求是否显式要求不使用缓存（no-store / no-cache / Pragma: no-cache） */
export function forbidsCache(headers: Record<string, unknown>): boolean {
  const cacheControl = (headerOf(headers, 'cache-control') ?? '').toLowerCase();
  if (/\bno-store\b/.test(cacheControl) || /\bno-cache\b/.test(cacheControl)) return true;
  const pragma = (headerOf(headers, 'pragma') ?? '').toLowerCase();
  return /\bno-cache\b/.test(pragma);
}

/** 响应是否声明了 Vary（除 Vary: * 外，任何变体都不能共用一份缓存） */
export function hasVary(headers: Record<string, unknown>): boolean {
  const vary = headerOf(headers, 'vary');
  return vary !== null && vary.trim() !== '';
}

/**
 * 判断一次响应是否可缓存。
 *
 * @param method 请求方法（只有 GET 可缓存）
 * @param status 上游状态码（只有 200 可缓存）
 * @param headers 上游响应头（存在 set-cookie / Vary / 流式 content-type 即不缓存）
 * @param reqHeaders 请求头（可选）：带 Authorization / Cookie，或显式 no-store 时不缓存。
 *                   不传时退化为 v0.11.7 的行为，保持既有调用与单测兼容。
 * @param opts 二期：varyMode=accept-language 时允许缓存「Vary 仅含 accept-language」
 *             的响应（键里已带上语言，不会串）。默认 strict 保持一期行为。
 */
export function isCacheable(
  method: string,
  status: number,
  headers: Record<string, unknown>,
  reqHeaders?: Record<string, unknown>,
  opts?: { varyMode?: VaryMode },
): boolean {
  if (String(method ?? '').toUpperCase() !== 'GET') return false;
  if (status !== 200) return false;
  const setCookie = headerOf(headers, 'set-cookie');
  if (setCookie !== null && setCookie !== '') return false;
  const contentType = headerOf(headers, 'content-type');
  if (contentType && STREAM_CONTENT_TYPE.test(contentType)) return false;
  // 变体响应：无法安全复用（宁可回源）
  if (hasVary(headers)) {
    // 二期放宽：只放宽「Vary 恰好是 accept-language」且策略允许的情况
    const relaxable = opts?.varyMode === 'accept-language' && varyIsAcceptLanguageOnly(headerOf(headers, 'vary'));
    if (!relaxable) return false;
  }
  if (reqHeaders) {
    // 带凭证的响应天然是「这个人」的，缓存给下一个人就是越权
    if (hasCredentials(reqHeaders)) return false;
    if (forbidsCache(reqHeaders)) return false;
  }
  return true;
}

/** body 是否在缓存体积上限内（maxBytes 可配，缺省 512KB） */
export function isCacheableBody(body: Buffer | null | undefined, maxBytes: number = MAX_CACHE_BODY_BYTES): boolean {
  return !!body && body.length > 0 && body.length <= maxBytes;
}

/**
 * 定长 LRU：get 命中会刷新最近使用顺序，set 超限时淘汰最旧条目。
 * 时间注入（now）便于单测，不依赖真实时钟。
 */
export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private staleHits = 0;

  constructor(private readonly max = MAX_CACHE_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  /** CDN 一期：读取聚合统计（快照） */
  stats(): CacheStats {
    let bytes = 0;
    for (const e of this.entries.values()) bytes += e.body?.length ?? 0;
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      currentEntries: this.entries.size,
      currentBytes: bytes,
      staleHits: this.staleHits,
    };
  }

  /** CDN 一期：列出当前缓存条目（供管理页预览，body 不外带） */
  list(limit = 100): Array<Omit<CacheEntry, 'body'> & { sizeBytes: number }> {
    const out: Array<Omit<CacheEntry, 'body'> & { sizeBytes: number }> = [];
    let i = 0;
    for (const e of this.entries.values()) {
      if (i++ >= limit) break;
      const { body, ...rest } = e;
      out.push({ ...rest, sizeBytes: body?.length ?? 0 });
    }
    return out;
  }

  /**
   * 命中且未过期才返回；过期条目顺手删除。
   *
   * 二期 stale-while-revalidate：条目过期但仍在 staleUntil 宽限期内时，
   * 返回带 `stale: true` 的条目（调用方回 x-cache: STALE），并把它从缓存里删掉，
   * 这样**下一个**请求会回源拿新内容——用「过期后最多回一次 stale」的方式
   * 把回源压力从「刚好撞上过期的那一个请求」挪开，而不引入后台抓取
   * （后台抓取会绕过改写/WAF 链路，风险大于收益）。
   */
  get(key: string, now: number = Date.now()): CacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (entry.expiresAt <= now) {
      if (entry.staleUntil && now < entry.staleUntil) {
        this.entries.delete(key);
        this.staleHits++;
        entry.hitCount = (entry.hitCount ?? 0) + 1;
        entry.lastHitAt = now;
        return { ...entry, stale: true };
      }
      this.entries.delete(key);
      this.misses++;
      return null;
    }
    this.hits++;
    entry.hitCount = (entry.hitCount ?? 0) + 1;
    entry.lastHitAt = now;
    // 刷新 LRU 顺序
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /** 写入条目；ttlSeconds <= 0 视为不缓存 */
  set(entry: CacheEntry, ttlSeconds: number, staleSeconds = 0): void {
    if (!(ttlSeconds > 0)) return;
    const key = entry.key;
    if (this.entries.has(key)) this.entries.delete(key);
    const storedAt = entry.storedAt || Date.now();
    const expiresAt = entry.expiresAt || storedAt + ttlSeconds * 1000;
    this.entries.set(key, {
      ...entry,
      hitCount: entry.hitCount ?? 0,
      storedAt,
      expiresAt,
      staleUntil: staleSeconds > 0 ? expiresAt + staleSeconds * 1000 : undefined,
    });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      this.evictions++;
    }
  }

  /** 删除单个条目（供调用方在 stale 命中后让下一次请求回源） */
  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** CDN 一期：按 key 前缀清除（用于按站点清除 siteId|），返回清除条数 */
  purgeByPrefix(prefix: string): number {
    let n = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key === prefix || key.startsWith(prefix)) {
        this.entries.delete(key);
        n++;
      }
    }
    return n;
  }

  /** CDN 一期：按 key 子串清除（用于按 URL 片段清除，URL 位于键尾部） */
  purgeByContains(fragment: string): number {
    let n = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key.includes(fragment)) {
        this.entries.delete(key);
        n++;
      }
    }
    return n;
  }
}
