/**
 * 第3条：完整请求 URL 展示（路径匹配改革）。
 *
 * 过去流量里只记录 / 显示裸路径 `user/user/updateDeviceBatteryEx`，
 * 既看不出请求打到哪个域名，也把查询参数（deviceId=xxx）丢在另一个字段里。
 * 现在统一拼成**标准 URL**：
 *
 *   http://host:port/path?deviceId=xxx
 *
 * v2.0.0-a14 路径标准化：此前展示成 `[ http://host/path ]? query`，
 * 方括号与空格既不符合 URL 规范，复制出来也不能直接访问。现在 display
 * 与 absolute 一致——无方括号、无空格，可直接复制打开。
 *
 * 纯函数：不依赖 Vue / DOM，可被服务端单测逐字复用。
 */

import { parseHeaderPairs, headerValue } from './traffic-display';
import type { TrafficRow } from '../types';

export interface RequestUrlParts {
  /** 协议：http / https */
  scheme: string;
  /** Host 头原值（可能含端口），如 mrjiang32.xyz:8080 */
  host: string;
  /** 索引主体：scheme://host/path（不含 query），方括号内的部分 */
  base: string;
  /** 查询串（不含前导 ?），无则空串 */
  query: string;
  /** 完整展示：标准 URL http://host/path?query（与 absolute 一致） */
  display: string;
  /** 可直接复制的完整绝对 URL：http://host/path?query */
  absolute: string;
}

/** Host 头（含端口原样保留） */
export function hostFromHeaders(reqHeaders: string | null | undefined): string {
  return String(headerValue(parseHeaderPairs(reqHeaders), 'host') ?? '').trim();
}

/** 端口是否已被 Host 头包含（host:port 形式） */
function hostHasPort(host: string): boolean {
  // IPv6 用 [::1]:8080；IPv4/域名用 host:8080。简单判：最后一个冒号后是数字
  const idx = host.lastIndexOf(':');
  if (idx <= 0) return false;
  return /^\d+$/.test(host.slice(idx + 1));
}

/**
 * 从流量行拼出完整请求 URL。
 * - host 取 Host 头；缺失时回退 listenIp:listenPort，再回退占位 host
 * - scheme：有 TLS 版本或端口 443 → https，否则 http
 * - 端口：Host 已带端口则不重复追加，否则补 listenPort（若与 scheme 默认端口不同）
 */
export function requestUrlParts(row: Pick<
  TrafficRow,
  'reqHeaders' | 'path' | 'query' | 'listenIp' | 'listenPort' | 'tlsVersion' | 'scheme' | 'host'
>): RequestUrlParts {
  // v2.0.0-a2：优先用落库的 scheme/host（真实入站口径）；
  // 历史行没有这两列时再回退到「Host 头 + 端口/TLS 推断」。
  const storedHost = String(row.host ?? '').trim();
  const headerHost = storedHost || hostFromHeaders(row.reqHeaders);
  let host = headerHost;
  if (!host) {
    const ip = String(row.listenIp ?? '').trim();
    const port = typeof row.listenPort === 'number' && row.listenPort > 0 ? row.listenPort : 0;
    host = ip ? (port ? `${ip}:${port}` : ip) : 'localhost';
  }

  const port = typeof row.listenPort === 'number' && row.listenPort > 0 ? row.listenPort : 0;
  const storedScheme = row.scheme === 'https' || row.scheme === 'http' ? row.scheme : '';
  const https = storedScheme
    ? storedScheme === 'https'
    : Boolean(row.tlsVersion) || port === 443 || /(^|:)443$/.test(host);
  const scheme = https ? 'https' : 'http';
  // Host 头已含端口就不再追加 listenPort（避免 host:8080:8080）
  const hostWithPort = hostHasPort(host) || !port ? host : `${host}:${port}`;

  const rawPath = String(row.path ?? '').trim();
  const path = rawPath ? `/${rawPath.replace(/^\/+/, '')}` : '/';
  const base = `${scheme}://${hostWithPort}${path}`;

  const query = String(row.query ?? '').trim().replace(/^\?/, '');
  const absolute = query ? `${base}?${query}` : base;
  // v2.0.0-a14：路径标准化——去掉方括号与空格，展示即可复制的标准 URL
  const display = absolute;

  return { scheme, host: hostWithPort, base, query, display, absolute };
}

/** 完整 URL 展示文本（方括号内索引主体 + ? 查询串） */
export function requestUrlText(row: Pick<
  TrafficRow,
  'reqHeaders' | 'path' | 'query' | 'listenIp' | 'listenPort' | 'tlsVersion' | 'scheme' | 'host'
>): string {
  return requestUrlParts(row).display;
}
