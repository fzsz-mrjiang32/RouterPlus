/**
 * 通配模式 → 正则的编译缓存。
 *
 * v0.11.8：此前每次规则匹配都 `new RegExp(...)`。`matchPath='*'` 的 WAF 规则会命中
 * 每一个请求，100 条规则 × 1000 rps ≈ 每秒 10 万次正则构造，全部落在代理热路径上。
 * 模式串在请求之间是稳定的（改动会 invalidate 规则缓存），所以这里按模式串记忆即可，
 * 命中率接近 100%。上限 500 条防止用户反复编辑产生无限增长。
 *
 * 注意：缓存里的正则不带 g / y 标志，`.test()` 无 lastIndex 副作用，可安全共享。
 */
const GLOB_CACHE_MAX = 500;
const globCache = new Map<string, RegExp>();

/** 把规则里的 matchPath（支持 * 通配）编译成正则，用于匹配去掉前导 / 后的路径 */
export function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const compiled = new RegExp(`^${escaped}$`, 'i');
  if (globCache.size >= GLOB_CACHE_MAX) globCache.clear();
  globCache.set(pattern, compiled);
  return compiled;
}

/** 清空编译缓存（单测隔离用） */
export function clearGlobCache(): void {
  globCache.clear();
}

/**
 * 路径归一化：去掉前后斜杠。
 * 入参防护（F10.20 缺陷 4）：null/undefined/非字符串返回 ''，绝不 throw。
 */
export function normalizePath(p: unknown): string {
  if (typeof p !== 'string') return '';
  return p.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * 规则模式归一化（F10.20）：
 * - null/undefined/空白 → 返回原值，由调用方按通配处理（空模式=通配）；
 * - 带前导斜杠的模式（/api/*）与请求路径同口径归一化（api/*），
 *   根除「pattern ^/api/.* vs 归一化路径 api/...」的系统性错位。
 * 与 normalizePath 的区别：这里只做编译前归一化，不改变空值语义。
 */
export function normalizeRulePattern(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return normalizePath(raw);
}

/**
 * 规则路径「落库」归一化（v0.10.1）。
 *
 * 约定：规则路径一律带前导斜杠，三种写法语义明确——
 *   `/`        仅根路径（请求 / 或空路径）
 *   `/api/*`   通配（* 任意串、? 单字符）
 *   `/foo`     精确相等
 *
 * 为什么必须带前导斜杠：v0.10.0 前端在保存前把前导 `/` 剥掉，
 * 用户输入 `/`（根目录规则）就变成空串；而匹配层把空串当「通配所有请求」，
 * 于是一条本该只匹配根路径的规则变成了全局拦截——「根目录规则没掉了」的根因。
 *
 * 这里不 throw：历史数据、脚本导入、协议种子都可能传不带斜杠的路径，
 * 统一补齐即可（补齐不改变匹配语义，因为匹配前双侧都会 normalizePath）。
 * 空值/非字符串按根路径处理，绝不再解释成通配。
 */
export function normalizeRulePath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const s = raw.trim();
  if (!s) return '/';
  return s.startsWith('/') ? s : `/${s}`;
}

export function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : url + '/';
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
