import { describe, expect, it } from 'vitest';
import type { Site } from '@prisma/client';
import {
  normalizePrefix,
  pathMatchesSite,
  sitePortBindings,
  sitePublicUrls,
  upstreamPathFor,
} from '../src/gateway/site.service';

/** 只填被测字段，其余给最小默认值 */
function site(patch: Partial<Site>): Site {
  return {
    id: 's1',
    name: 'demo',
    enabled: true,
    listenPort: 80,
    tlsPort: 443,
    protocols: 'both',
    serverNames: 'a.example.com',
    sourcePath: '',
    tls: true,
    certificateId: null,
    targetScheme: 'https',
    targetHost: 'logs.boeyu.com',
    targetPort: 443,
    targetPath: '',
    preserveHost: false,
    identityModuleId: null,
    extraHeaders: '{}',
    isConsole: false,
    orderNo: 100,
    note: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...patch,
  } as Site;
}

describe('normalizePrefix', () => {
  it('统一成以 / 开头、不以 / 结尾', () => {
    expect(normalizePrefix('fzsz/')).toBe('/fzsz');
    expect(normalizePrefix('/fzsz')).toBe('/fzsz');
    expect(normalizePrefix('//fzsz//')).toBe('/fzsz');
  });
  it('空串与 / 都视为无前缀', () => {
    expect(normalizePrefix('')).toBe('');
    expect(normalizePrefix('/')).toBe('');
    expect(normalizePrefix(null)).toBe('');
  });
});

describe('upstreamPathFor 双向目录映射', () => {
  const s = site({ sourcePath: '/fzsz', targetPath: '/boeyuLogs' });

  it('去掉入站前缀，再拼上游前缀', () => {
    expect(upstreamPathFor(s, 'fzsz/abc')).toBe('/boeyuLogs/abc');
    expect(upstreamPathFor(s, '/fzsz/abc/d')).toBe('/boeyuLogs/abc/d');
  });
  it('前缀本身映射到上游目录根', () => {
    expect(upstreamPathFor(s, 'fzsz')).toBe('/boeyuLogs/');
  });
  it('没有上游前缀时保留剩余路径', () => {
    expect(upstreamPathFor(site({ sourcePath: '/fzsz' }), 'fzsz/a')).toBe('/a');
  });
  it('两侧都没有前缀时就是原路径', () => {
    expect(upstreamPathFor(site({}), 'a/b')).toBe('/a/b');
  });
  it('不会误剥离相似前缀', () => {
    // /fzsz2 不属于 /fzsz
    expect(upstreamPathFor(s, 'fzsz2/a')).toBe('/boeyuLogs/fzsz2/a');
  });
});

describe('pathMatchesSite', () => {
  const s = site({ sourcePath: '/fzsz' });
  it('命中前缀本身与子路径', () => {
    expect(pathMatchesSite(s, 'fzsz')).toBe(true);
    expect(pathMatchesSite(s, 'fzsz/a/b')).toBe(true);
  });
  it('不命中相似前缀与其它路径', () => {
    expect(pathMatchesSite(s, 'fzsz2')).toBe(false);
    expect(pathMatchesSite(s, 'other')).toBe(false);
  });
  it('无前缀时匹配全部', () => {
    expect(pathMatchesSite(site({}), 'anything/here')).toBe(true);
  });
});

describe('sitePortBindings 协议模式', () => {
  it('both 同时占用 HTTP 与 HTTPS 端口', () => {
    expect(sitePortBindings(site({ protocols: 'both', listenPort: 80, tlsPort: 443 }))).toEqual([
      { port: 80, tls: false },
      { port: 443, tls: true },
    ]);
  });
  it('http 只占明文端口', () => {
    expect(sitePortBindings(site({ protocols: 'http', listenPort: 8080 }))).toEqual([{ port: 8080, tls: false }]);
  });
  it('https 只占 TLS 端口', () => {
    expect(sitePortBindings(site({ protocols: 'https', tlsPort: 8443 }))).toEqual([{ port: 8443, tls: true }]);
  });
  it('legacy 沿用 listenPort + tls', () => {
    expect(sitePortBindings(site({ protocols: 'legacy', listenPort: 8081, tls: false }))).toEqual([
      { port: 8081, tls: false },
    ]);
  });
});

describe('sitePublicUrls', () => {
  it('both 模式给出两条地址，默认端口不显示端口号', () => {
    expect(sitePublicUrls(site({ protocols: 'both', sourcePath: '/fzsz' }))).toEqual([
      'http://a.example.com/fzsz',
      'https://a.example.com/fzsz',
    ]);
  });
  it('非默认端口保留端口号', () => {
    expect(sitePublicUrls(site({ protocols: 'http', listenPort: 8080, sourcePath: '' }))).toEqual([
      'http://a.example.com:8080',
    ]);
  });
});
