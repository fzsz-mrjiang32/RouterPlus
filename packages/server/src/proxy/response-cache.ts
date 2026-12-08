/**
 * 站点级响应缓存（进程内 LRU）。
 *
 * 设计取舍：
 * - 只在 GET + 200 + 无 set-cookie + 非流式 content-type + body ≤ 512KB 时缓存，
 *   保证不会把「带登录态」或「无限流」的响应错误地复用给别的客户端。
 * - 键 = 站点 id + method + 完整 URL，避免同名路径在不同站点间串味。
 * - 上限 200 条，超限淘汰最久未使用的条目（Map 迭代顺序即插入顺序）。
 */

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
function headerOf(headers: Record<string, unknown>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : '';
    if (value === undefined || value === null) return null;
    return String(value);
  }
  return null;
}

/**
 * 判断一次响应是否可缓存。
 *
 * @param method 请求方法（只有 GET 可缓存）
 * @param status 上游状态码（只有 200 可缓存）
 * @param headers 上游响应头（存在 set-cookie 即不缓存；流式 content-type 不缓存）
 */
export function isCacheable(method: string, status: number, headers: Record<string, unknown>): boolean {
  if (String(method ?? '').toUpperCase() !== 'GET') return false;
  if (status !== 200) return false;
  const setCookie = headerOf(headers, 'set-cookie');
  if (setCookie !== null && setCookie !== '') return false;
  const contentType = headerOf(headers, 'content-type');
  if (contentType && STREAM_CONTENT_TYPE.test(contentType)) return false;
  return true;
}

/** body 是否在缓存体积上限内 */
export function isCacheableBody(body: Buffer | null | undefined): boolean {
  return !!body && body.length > 0 && body.length <= MAX_CACHE_BODY_BYTES;
}

/**
 * 定长 LRU：get 命中会刷新最近使用顺序，set 超限时淘汰最旧条目。
 * 时间注入（now）便于单测，不依赖真实时钟。
 */
export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly max = MAX_CACHE_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  /** 命中且未过期才返回；过期条目顺手删除 */
  get(key: string, now: number = Date.now()): CacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    // 刷新 LRU 顺序
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /** 写入条目；ttlSeconds <= 0 视为不缓存 */
  set(entry: CacheEntry, ttlSeconds: number): void {
    if (!(ttlSeconds > 0)) return;
    const key = entry.key;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
