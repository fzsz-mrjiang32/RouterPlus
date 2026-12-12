/**
 * 站点内部路径的统一表示（v2.0.0-a2）。
 *
 * 历史问题：流量列表用 `scheme://host/path`，但统计页的 Top 路径只存裸 `path`，
 * Worker/Page 绑定也只有路径没有 host —— 同一个 `/api` 在多个域名下无法区分，
 * 统计与绑定都只能靠猜。这里把「一条站点内部路由」收敛成唯一口径：
 *
 *     HTTP(S)://HOST[:PORT]/PATH
 *
 * 约定：
 * - host 统一小写、去掉末尾的点；IPv6 字面量去掉方括号；
 * - 默认端口不展示（http:80 / https:443），非默认端口保留 `:port`；
 * - path 一定以 `/` 开头（空串归一为 `/`）；
 * - 绑定（Worker/Page）里的 hosts 允许通配 `*.example.com`，`*` 不跨域标签。
 *
 * 纯函数、零依赖：代理热路径、GraphQL、前端预填、单测都复用同一份语义。
 */

export type RouteScheme = 'http' | 'https';

/** 从 `host[:port]` / `[v6][:port]` 拆出的主机与端口（port=0 表示未显式指定） */
export interface HostPort {
  host: string;
  port: number;
}

/** 一条完整路由 */
export interface RouteSpec {
  scheme: RouteScheme;
  /** 归一化后的主机名（无端口、小写）；空串表示任意主机 */
  host: string;
  /** 0 = 使用协议默认端口 */
  port: number;
  /** 以 / 开头；空串归一为 / */
  path: string;
}

/** 协议默认端口 */
export function defaultPort(scheme: RouteScheme): number {
  return scheme === 'https' ? 443 : 80;
}

/**
 * 去掉端口、转小写；IPv6 字面量去掉方括号。
 * 与 gateway/site.service.ts 的历史实现保持逐字兼容（站点匹配依赖它）。
 */
export function normalizeHost(raw: string | undefined | null): string {
  if (!raw) return '';
  let h = String(raw).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  const colon = h.lastIndexOf(':');
  // 只有一个冒号才当作 host:port（多冒号是裸 IPv6）
  if (colon > 0 && h.indexOf(':') === colon) h = h.slice(0, colon);
  return h.replace(/\.$/, '');
}

/** 把 `host[:port]` 拆成 { host, port }；IPv6 支持 `[::1]:8080` */
export function splitHostPort(raw: string | undefined | null): HostPort {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return { host: '', port: 0 };
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) {
      const host = s.slice(1, end);
      const rest = s.slice(end + 1);
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : 0;
      return { host, port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0 };
    }
    return { host: s.replace(/^\[|\]$/g, ''), port: 0 };
  }
  const colon = s.lastIndexOf(':');
  if (colon > 0 && s.indexOf(':') === colon) {
    const port = Number(s.slice(colon + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: s.slice(0, colon).replace(/\.$/, ''), port };
    }
  }
  return { host: s.replace(/\.$/, ''), port: 0 };
}

/** IPv6 加回方括号，便于拼 origin */
function hostForOrigin(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** 拼 origin：https://example.com / http://example.com:8080 */
export function formatOrigin(scheme: RouteScheme, host: string, port = 0): string {
  const h = normalizeHost(host);
  if (!h) return '';
  const suffix = port > 0 && port !== defaultPort(scheme) ? `:${port}` : '';
  return `${scheme}://${hostForOrigin(h)}${suffix}`;
}

/** 路径归一：保证以 / 开头、去掉末尾斜杠（根路径除外） */
export function normalizeRoutePath(raw: string | undefined | null): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '/') return '/';
  return `/${s.replace(/^\/+/, '').replace(/\/+$/, '')}`;
}

/** 由 scheme + host[:port] + path 拼出唯一路由字符串 */
export function formatRoute(scheme: RouteScheme, hostHeader: string, path: string): string {
  const { host, port } = splitHostPort(hostHeader);
  const origin = formatOrigin(scheme, host, port);
  return `${origin}${normalizeRoutePath(path)}`;
}

/** 由已拆分的字段拼路由（统计/日志写入用，避免再解析一次） */
export function routeFromParts(
  scheme: RouteScheme,
  host: string,
  port: number,
  path: string,
): string {
  return `${formatOrigin(scheme, host, port)}${normalizeRoutePath(path)}`;
}

/** 从请求头里取 Host（大小写不敏感），返回原值（可能含端口） */
export function hostHeaderOf(headers: Record<string, unknown> | null | undefined): string {
  if (!headers) return '';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'host') continue;
    if (v === undefined || v === null) return '';
    return String(Array.isArray(v) ? v[0] ?? '' : v).trim();
  }
  return '';
}

/**
 * 推断入站协议。
 *
 * 优先显式信号：`x-forwarded-proto`（反向代理链路）→ 监听端口 443。
 * 注意不能用 `tlsVersion`：流量行里的 tlsVersion 是**上游** TLS 版本，不是入站。
 */
export function inferScheme(
  headers: Record<string, unknown> | null | undefined,
  listenPort?: number | null,
): RouteScheme {
  const fwd = headers
    ? Object.entries(headers).find(([k]) => k.toLowerCase() === 'x-forwarded-proto')?.[1]
    : undefined;
  const first = String(Array.isArray(fwd) ? fwd[0] ?? '' : fwd ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (first === 'https' || first === 'http') return first;
  if (typeof listenPort === 'number' && listenPort === 443) return 'https';
  return 'http';
}

/** 通配符 `*.example.com` 匹配 a.example.com，不匹配 example.com 本身（与 nginx 一致） */
export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (p === host) return true;
  if (p === '*') return true;
  if (p.startsWith('*.')) {
    const suffix = p.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  if (p.startsWith('.')) return host.endsWith(p) && host.length > p.length;
  return false;
}

/** 逗号/空白分隔的 host 列表（绑定字段的存储格式） */
export function splitHostPatterns(raw: string | null | undefined): string[] {
  return String(raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** 单个 host 绑定是否合法（域名 / 通配 / 可选端口）；与前端校验同一口径 */
export function isValidHostPattern(pattern: string): boolean {
  const p = String(pattern ?? '').trim().toLowerCase();
  if (!p) return false;
  return /^(\*|(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?)$/.test(p);
}

/**
 * 绑定的 hosts 是否命中请求 Host。
 * 空 hosts = 不限制主机（兼容旧数据：旧 Worker/Page 只有路径）。
 */
export function hostListMatches(
  patterns: readonly string[],
  hostHeader: string | null | undefined,
): boolean {
  if (!patterns.length) return true;
  const { host } = splitHostPort(hostHeader);
  if (!host) return false;
  return patterns.some((p) => hostMatches(p, host));
}

/** 一个 token 是否像主机名（用于区分 `example.com/api/*` 与 `api/*`） */
function looksLikeHost(token: string): boolean {
  const t = token.trim().toLowerCase();
  if (!t) return false;
  // 逗号分隔的多主机：每个都要像主机
  if (t.includes(',')) return t.split(',').every((part) => looksLikeHost(part));
  if (t === 'localhost' || t.startsWith('*') || t.startsWith('[')) return true;
  if (/:\d+$/.test(t)) return true;
  // 含点且只由域名允许字符组成：example.com / api.example.com
  return t.includes('.') && /^[a-z0-9.*_-]+$/.test(t);
}

/**
 * 解析绑定输入（Cloudflare 风格）：
 *
 *   example.com/api/*          → hosts=[example.com], path=/api/*
 *   https://example.com/api/*  → hosts=[example.com], path=/api/*
 *   *.example.com/*            → hosts=[*.example.com], path=/*
 *   a.com,b.com/api/*          → hosts=[a.com,b.com], path=/api/*
 *   /api/* 或 api/*            → hosts=[], path=/api/*
 *   example.com                → hosts=[example.com], path=''
 *
 * 空 path 由调用方解释：Worker 视为全部路径（/*），Page 视为根前缀（''）。
 */
export function parseBindingRoute(raw: string | null | undefined): { hosts: string[]; path: string } {
  let s = String(raw ?? '').trim();
  if (!s) return { hosts: [], path: '' };
  // 去掉协议前缀（scheme 不参与绑定，入站协议由监听端口决定）
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');

  const slash = s.indexOf('/');
  let hostPart = '';
  let pathPart = s;
  if (slash > 0) {
    const candidate = s.slice(0, slash);
    if (looksLikeHost(candidate)) {
      hostPart = candidate;
      pathPart = s.slice(slash);
    }
  } else if (slash < 0 && looksLikeHost(s)) {
    hostPart = s;
    pathPart = '';
  }

  const hosts = splitHostPatterns(hostPart);
  const rawPath = pathPart.trim();
  return { hosts, path: rawPath ? normalizeRoutePath(rawPath) : '' };
}

/**
 * 绑定展示用的路由串：
 *   hosts=[a.com] + /api/*   → https://a.com/api/*
 *   hosts=[] + /api/*        → <any-host>/api/*
 */
export function bindingRouteLabel(hosts: readonly string[], path: string): string {
  const p = path ? normalizeRoutePath(path) : '';
  if (!hosts.length) return `*${p || '/*'}`;
  return hosts.map((h) => `https://${h}${p || '/*'}`).join(', ');
}

/**
 * 解析完整路由文本（`https://host:port/path` / `host/path` / `/path`）。
 * 解析失败返回 null（调用方据此决定忽略或报错）。
 */
export function parseRouteSpec(raw: string | null | undefined): RouteSpec | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const schemeMatch = /^(https?):\/\//i.exec(text);
  const scheme: RouteScheme = schemeMatch ? (schemeMatch[1].toLowerCase() as RouteScheme) : 'https';
  const rest = schemeMatch ? text.slice(schemeMatch[0].length) : text;
  const slash = rest.indexOf('/');
  const hostPart = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash) : '/';
  const { host, port } = splitHostPort(hostPart);
  if (!host) return null;
  return { scheme, host, port, path: normalizeRoutePath(path) };
}
