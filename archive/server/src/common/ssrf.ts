import { ensureTrailingSlash } from './path';

/**
 * SSRF 防护：拼出的目标 URL 必须落在 UPSTREAM_BASE 的 origin + path 前缀之内。
 * 任何越界（换域名、换端口、../ 跳出前缀）都抛错。
 */
export function assertInScope(upstreamBase: string, targetHref: string): URL {
  const base = new URL(ensureTrailingSlash(upstreamBase));
  const target = new URL(targetHref);

  if (target.origin !== base.origin) {
    throw new Error(`SSRF: origin mismatch (${target.origin} != ${base.origin})`);
  }

  const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
  if (target.pathname !== base.pathname && !target.pathname.startsWith(basePath)) {
    throw new Error(`SSRF: path prefix mismatch (${target.pathname} !~ ${basePath})`);
  }

  return target;
}

export function buildUpstreamUrl(upstreamBase: string, normalizedPath: string, queryString: string): URL {
  const base = ensureTrailingSlash(upstreamBase);
  const rel = normalizedPath + (queryString ? `?${queryString}` : '');
  return assertInScope(base, new URL(rel, base).href);
}

/**
 * 规则透传 URL（F10.17）保存时校验：协议白名单 http/https + 私网/本机段拦截。
 * 与 redirect 目标的 sanitizeRedirectTarget 不同：透传允许任意公网 host（管理员显式配置），
 * 但绝不允许指回私网/本机（SSRF 打内网）。
 * @throws Error 非法地址（调用方转成 400 返回给前端）
 */
export function validateExternalTargetUrl(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('透传 URL 不是合法地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('透传 URL 只支持 http / https');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const clean = host.replace(/^::ffff:/i, '');
  if (
    clean === 'localhost' ||
    clean === '::1' ||
    clean.endsWith('.local') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(clean) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean) ||
    /^f[cd][0-9a-f]{2}:/.test(clean) ||
    clean.endsWith('.internal')
  ) {
    throw new Error('透传 URL 不允许指向内网 / 本机地址（SSRF 防护）');
  }
  return url.toString();
}
