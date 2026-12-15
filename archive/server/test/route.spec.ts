import { describe, expect, it } from 'vitest';
import {
  bindingRouteLabel,
  formatOrigin,
  formatRoute,
  hostListMatches,
  hostMatches,
  inferScheme,
  isValidHostPattern,
  normalizeRoutePath,
  parseBindingRoute,
  parseRouteSpec,
  splitHostPatterns,
  splitHostPort,
} from '../src/common/route';

describe('splitHostPort / normalizeHost', () => {
  it('拆分域名与端口，去掉末尾点', () => {
    expect(splitHostPort('A.Example.com.:8443')).toEqual({ host: 'a.example.com', port: 8443 });
    expect(splitHostPort('a.example.com')).toEqual({ host: 'a.example.com', port: 0 });
  });
  it('IPv6 支持方括号与端口，裸 IPv6 不被误拆', () => {
    expect(splitHostPort('[::1]:8080')).toEqual({ host: '::1', port: 8080 });
    expect(splitHostPort('[2001:db8::1]')).toEqual({ host: '2001:db8::1', port: 0 });
    expect(splitHostPort('2001:db8::1')).toEqual({ host: '2001:db8::1', port: 0 });
  });
});

describe('formatOrigin / formatRoute', () => {
  it('默认端口不展示，非默认端口保留', () => {
    expect(formatOrigin('https', 'a.com', 443)).toBe('https://a.com');
    expect(formatOrigin('http', 'a.com', 80)).toBe('http://a.com');
    expect(formatOrigin('http', 'a.com', 8080)).toBe('http://a.com:8080');
  });
  it('IPv6 加回方括号', () => {
    expect(formatOrigin('https', '::1', 443)).toBe('https://[::1]');
  });
  it('formatRoute 统一成 http(s)://host[:port]/path', () => {
    expect(formatRoute('https', 'a.com', 'api/x')).toBe('https://a.com/api/x');
    expect(formatRoute('http', 'a.com:8080', '/api/x')).toBe('http://a.com:8080/api/x');
    expect(formatRoute('https', '', '/api')).toBe('/api');
  });
});

describe('normalizeRoutePath', () => {
  it('保证以 / 开头、去掉末尾斜杠', () => {
    expect(normalizeRoutePath('')).toBe('/');
    expect(normalizeRoutePath('/')).toBe('/');
    expect(normalizeRoutePath('api//x/')).toBe('/api//x');
  });
});

describe('inferScheme', () => {
  it('x-forwarded-proto 优先，其次 443 端口', () => {
    expect(inferScheme({ 'x-forwarded-proto': 'https' }, 8080)).toBe('https');
    expect(inferScheme({}, 443)).toBe('https');
    expect(inferScheme({}, 8080)).toBe('http');
    expect(inferScheme(null, null)).toBe('http');
  });
});

describe('hostMatches / hostListMatches', () => {
  it('通配 *.example.com 不匹配裸域', () => {
    expect(hostMatches('*.example.com', 'a.example.com')).toBe(true);
    expect(hostMatches('*.example.com', 'example.com')).toBe(false);
    expect(hostMatches('*', 'anything')).toBe(true);
  });
  it('hosts 为空 = 不限主机；含端口也能匹配', () => {
    expect(hostListMatches([], 'a.com:8080')).toBe(true);
    expect(hostListMatches(['a.com'], 'A.COM:8080')).toBe(true);
    expect(hostListMatches(['b.com'], 'a.com')).toBe(false);
  });
});

describe('parseBindingRoute（Cloudflare 风格输入）', () => {
  it('example.com/api/* → host + path', () => {
    expect(parseBindingRoute('example.com/api/*')).toEqual({ hosts: ['example.com'], path: '/api/*' });
    expect(parseBindingRoute('https://example.com/api/*')).toEqual({ hosts: ['example.com'], path: '/api/*' });
  });
  it('多 host 与通配', () => {
    expect(parseBindingRoute('a.com,*.b.com/api/*')).toEqual({ hosts: ['a.com', '*.b.com'], path: '/api/*' });
  });
  it('纯路径不会被误当主机', () => {
    expect(parseBindingRoute('/api/*')).toEqual({ hosts: [], path: '/api/*' });
    expect(parseBindingRoute('api/*')).toEqual({ hosts: [], path: '/api/*' });
  });
  it('只有主机时 path 为空', () => {
    expect(parseBindingRoute('example.com')).toEqual({ hosts: ['example.com'], path: '' });
    expect(parseBindingRoute('localhost:8080')).toEqual({ hosts: ['localhost:8080'], path: '' });
  });
});

describe('parseRouteSpec', () => {
  it('解析完整路由', () => {
    expect(parseRouteSpec('https://a.com:8443/api/x')).toEqual({
      scheme: 'https',
      host: 'a.com',
      port: 8443,
      path: '/api/x',
    });
    expect(parseRouteSpec('a.com/api')).toEqual({ scheme: 'https', host: 'a.com', port: 0, path: '/api' });
    expect(parseRouteSpec('/api')).toBeNull();
  });
});

describe('isValidHostPattern / bindingRouteLabel', () => {
  it('合法与非法主机名', () => {
    for (const ok of ['a.com', '*.a.com', 'localhost', 'a.com:8080', '*']) {
      expect(isValidHostPattern(ok), ok).toBe(true);
    }
    for (const bad of ['', 'a b.com', 'http://a.com', 'a.com/api']) {
      expect(isValidHostPattern(bad), bad).toBe(false);
    }
  });
  it('展示串统一为 https://host/path', () => {
    expect(bindingRouteLabel(['a.com'], '/api/*')).toBe('https://a.com/api/*');
    expect(bindingRouteLabel([], '/api/*')).toBe('*/api/*');
    expect(bindingRouteLabel(['a.com'], '')).toBe('https://a.com/*');
  });
  it('splitHostPatterns 支持逗号与空白', () => {
    expect(splitHostPatterns('a.com, *.b.com  c.com')).toEqual(['a.com', '*.b.com', 'c.com']);
  });
});
