/**
 * CDN 策略化缓存键（纯函数）。
 *
 * 在站点级键 siteId|method|url 基础上引入查询参数策略：
 * - all      ：保留完整查询串（默认，与既有行为一致）；
 * - ignore   ：丢弃全部查询参数；
 * - allowlist：只保留指定参数（按名字排序，避免顺序差异导致多份缓存）。
 *
 * 安全底线：调用方必须先用 hasCredentials / forbidsCache 拦截带凭证请求，
 * 本函数只负责键的生成，不放宽任何缓存资格判断。
 */
export type QueryMode = 'all' | 'ignore' | 'allowlist';

export interface CacheKeyPolicy {
  queryMode: QueryMode;
  queryAllow?: string;
}

/** 规范化查询模式，非法值回退 all */
export function normalizeQueryMode(v: string | null | undefined): QueryMode {
  return v === 'ignore' || v === 'allowlist' ? v : 'all';
}

/** 解析 allowlist 参数名（去空、去重） */
export function parseAllowlist(v: string | null | undefined): string[] {
  return Array.from(
    new Set(
      String(v ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

/**
 * 按策略构造路径+查询部分。
 * @param pathOnly URL 的 pathname（不含 query）
 * @param searchParams 查询串（含或不含前导 ?）
 */
export function policyPath(pathOnly: string, searchParams: string, policy: CacheKeyPolicy): string {
  const mode = normalizeQueryMode(policy.queryMode);
  if (mode === 'ignore' || !searchParams) return pathOnly;
  if (mode === 'all') {
    const q = searchParams.startsWith('?') ? searchParams.slice(1) : searchParams;
    return q ? `${pathOnly}?${q}` : pathOnly;
  }
  // allowlist：只保留指定参数，按参数名排序
  const allow = new Set(parseAllowlist(policy.queryAllow));
  if (allow.size === 0) return pathOnly;
  const q = searchParams.startsWith('?') ? searchParams.slice(1) : searchParams;
  const kept: string[] = [];
  for (const pair of q.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const name = decodeURIComponent(eq >= 0 ? pair.slice(0, eq) : pair);
    if (allow.has(name)) kept.push(pair);
  }
  kept.sort();
  return kept.length ? `${pathOnly}?${kept.join('&')}` : pathOnly;
}

/** 构造策略化缓存键：siteId|method|policyPath */
export function buildPolicyCacheKey(
  siteId: string | null | undefined,
  method: string,
  pathOnly: string,
  searchParams: string,
  policy: CacheKeyPolicy,
): string {
  const site = siteId && siteId.trim() ? siteId.trim() : 'default';
  const m = String(method ?? 'GET').toUpperCase();
  return `${site}|${m}|${policyPath(pathOnly, searchParams, policy)}`;
}
