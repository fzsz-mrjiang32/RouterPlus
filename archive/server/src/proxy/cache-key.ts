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

/**
 * Vary 策略（v2.0.0-b2 二期）。
 * - strict（默认）：响应带任何 Vary 都不缓存（一期行为，最安全）；
 * - accept-language：允许缓存「Vary 仅含 accept-language」的响应，
 *   并把 accept-language 纳入缓存键——同一 URL 的多语言版本各存一份，不会串。
 *
 * 注意：这里放宽的只是「Vary 导致的整条不缓存」，凭证/no-store 的安全前置
 * 完全不受影响（调用方仍在 hasCredentials / forbidsCache 处拦截）。
 */
export type VaryMode = 'strict' | 'accept-language';

export interface CacheKeyPolicy {
  queryMode: QueryMode;
  queryAllow?: string;
  varyMode?: VaryMode;
  /** varyMode=accept-language 时由调用方传入请求的 accept-language 值 */
  acceptLanguage?: string;
}

/** 规范化 Vary 策略，非法值回退 strict */
export function normalizeVaryMode(v: string | null | undefined): VaryMode {
  return v === 'accept-language' ? 'accept-language' : 'strict';
}

/**
 * Vary 头是否「只含 accept-language」（可被 accept-language 策略安全覆盖）。
 * 只要出现第二个变体维度（accept-encoding / x-device / * …）就返回 false，
 * 因为键里只带了 accept-language，其余维度被忽略就会串号。
 */
export function varyIsAcceptLanguageOnly(vary: string | null | undefined): boolean {
  const tokens = String(vary ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return tokens.length === 1 && tokens[0] === 'accept-language';
}

/** 规范化 accept-language：只保留主语言标签（zh-CN,zh;q=0.9 → zh-cn），避免权重串键 */
export function normalizeAcceptLanguage(v: string | null | undefined): string {
  const first = String(v ?? '').split(',')[0] ?? '';
  const tag = first.split(';')[0]?.trim().toLowerCase() ?? '';
  return tag.slice(0, 32);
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

/** 构造策略化缓存键：siteId|method|policyPath[|lang=xx] */
export function buildPolicyCacheKey(
  siteId: string | null | undefined,
  method: string,
  pathOnly: string,
  searchParams: string,
  policy: CacheKeyPolicy,
): string {
  const site = siteId && siteId.trim() ? siteId.trim() : 'default';
  const m = String(method ?? 'GET').toUpperCase();
  const base = `${site}|${m}|${policyPath(pathOnly, searchParams, policy)}`;
  // accept-language 策略：语言进键，同一 URL 的多语言响应互不覆盖
  if (normalizeVaryMode(policy.varyMode) === 'accept-language') {
    const lang = normalizeAcceptLanguage(policy.acceptLanguage);
    if (lang) return `${base}|lang=${lang}`;
  }
  return base;
}
