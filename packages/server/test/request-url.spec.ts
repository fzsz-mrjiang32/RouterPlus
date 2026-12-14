import { describe, expect, it } from 'vitest';

/**
 * 第3条：完整请求 URL 展示（路径匹配改革）纯函数回归。
 *
 * 实现：packages/web/src/utils/request-url.ts（零 Vue 依赖）。
 * 按仓库惯例逐字复制到 server 单测，避免把前端运行时拖进来；修改请两处同步。
 *
 * 用户给的验收样例：
 *   path=user/user/updateDeviceBatteryEx, Host=mrjiang32.xyz:8080, query=deviceId=xxx
 *   → http://mrjiang32.xyz:8080/user/user/updateDeviceBatteryEx?deviceId=xxx（v2.0.0-a14 标准化，无方括号/空格）
 */

interface HeaderPair { key: string; value: string }

function parseHeaderPairs(raw: string | null | undefined): HeaderPair[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.entries(value as Record<string, unknown>).map(([key, item]) => ({
        key,
        value: Array.isArray(item) ? item.join(', ') : item === null || item === undefined ? '' : String(item),
      }));
    }
  } catch { /* fallthrough */ }
  return [];
}

function headerValue(pairs: readonly HeaderPair[], name: string): string {
  return pairs.find((p) => p.key.toLowerCase() === name.toLowerCase())?.value ?? '';
}

function hostFromHeaders(reqHeaders: string | null | undefined): string {
  return String(headerValue(parseHeaderPairs(reqHeaders), 'host') ?? '').trim();
}

function hostHasPort(host: string): boolean {
  const idx = host.lastIndexOf(':');
  if (idx <= 0) return false;
  return /^\d+$/.test(host.slice(idx + 1));
}

interface Row {
  reqHeaders: string;
  path: string;
  query: string | null;
  listenIp?: string | null;
  listenPort?: number | null;
  tlsVersion?: string | null;
}

function requestUrlParts(row: Row) {
  const headerHost = hostFromHeaders(row.reqHeaders);
  let host = headerHost;
  if (!host) {
    const ip = String(row.listenIp ?? '').trim();
    const port = typeof row.listenPort === 'number' && row.listenPort > 0 ? row.listenPort : 0;
    host = ip ? (port ? `${ip}:${port}` : ip) : 'localhost';
  }
  const port = typeof row.listenPort === 'number' && row.listenPort > 0 ? row.listenPort : 0;
  const https = Boolean(row.tlsVersion) || port === 443 || /(^|:)443$/.test(host);
  const scheme = https ? 'https' : 'http';
  const hostWithPort = hostHasPort(host) || !port ? host : `${host}:${port}`;
  const rawPath = String(row.path ?? '').trim();
  const path = rawPath ? `/${rawPath.replace(/^\/+/, '')}` : '/';
  const base = `${scheme}://${hostWithPort}${path}`;
  const query = String(row.query ?? '').trim().replace(/^\?/, '');
  const absolute = query ? `${base}?${query}` : base;
  const display = absolute; // v2.0.0-a14：标准 URL，无方括号/空格
  return { scheme, host: hostWithPort, base, query, display, absolute };
}

describe('完整请求 URL（第3条）', () => {
  it('验收样例：Host 带端口 + query → 标准 URL（无方括号/空格）', () => {
    const parts = requestUrlParts({
      reqHeaders: JSON.stringify({ Host: 'mrjiang32.xyz:8080' }),
      path: 'user/user/updateDeviceBatteryEx',
      query: 'deviceId=xxx',
      listenPort: 8080,
    });
    expect(parts.base).toBe('http://mrjiang32.xyz:8080/user/user/updateDeviceBatteryEx');
    expect(parts.query).toBe('deviceId=xxx');
    expect(parts.display).toBe('http://mrjiang32.xyz:8080/user/user/updateDeviceBatteryEx?deviceId=xxx');
    expect(parts.display).not.toMatch(/[\[\]]/);
    expect(parts.display).not.toContain(' ');
    expect(parts.absolute).toBe('http://mrjiang32.xyz:8080/user/user/updateDeviceBatteryEx?deviceId=xxx');
  });

  it('Host 不含端口时补 listenPort，不重复', () => {
    const parts = requestUrlParts({
      reqHeaders: JSON.stringify({ host: 'a.com' }),
      path: '/api/x',
      query: null,
      listenPort: 8443,
    });
    expect(parts.base).toBe('http://a.com:8443/api/x');
    expect(parts.display).toBe('http://a.com:8443/api/x');
  });

  it('TLS / 443 → https 且不再追加默认端口', () => {
    const parts = requestUrlParts({
      reqHeaders: JSON.stringify({ host: 'secure.com' }),
      path: 'a/b',
      query: '',
      tlsVersion: 'TLSv1.3',
    });
    expect(parts.scheme).toBe('https');
    expect(parts.base).toBe('https://secure.com/a/b');
  });

  it('无 Host 头时回退 listenIp:listenPort', () => {
    const parts = requestUrlParts({ reqHeaders: '', path: 'p', query: null, listenIp: '127.0.0.1', listenPort: 9000 });
    expect(parts.base).toBe('http://127.0.0.1:9000/p');
  });

  it('根路径归一为 /，query 前导 ? 被剥离', () => {
    const parts = requestUrlParts({ reqHeaders: JSON.stringify({ host: 'x.com' }), path: '', query: '?a=1' });
    expect(parts.base).toBe('http://x.com/');
    expect(parts.absolute).toBe('http://x.com/?a=1');
  });
});
