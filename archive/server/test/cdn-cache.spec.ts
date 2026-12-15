import { describe, expect, it } from 'vitest';
import { ResponseCache, type CacheEntry, isCacheable, isCacheableBody } from '../src/proxy/response-cache';

describe('CDN 安全底线：凭证请求永不缓存', () => {
  it('带 Authorization 的请求即使命中缓存规则也不可缓存', () => {
    const respHeaders = { 'content-type': 'application/json' };
    expect(isCacheable('GET', 200, respHeaders, { authorization: 'Bearer x' })).toBe(false);
    expect(isCacheable('GET', 200, respHeaders, { cookie: 'sid=x' })).toBe(false);
  });

  it('无凭证匿名 GET 可缓存（CDN 命中的前提）', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'text/html' }, {})).toBe(true);
  });

  it('响应带 Vary 或 Set-Cookie 不可缓存，策略不能放宽', () => {
    expect(isCacheable('GET', 200, { vary: 'accept-language' }, {})).toBe(false);
    expect(isCacheable('GET', 200, { 'set-cookie': 'a=b' }, {})).toBe(false);
  });
});

function entry(key: string, now: number, siteId: string | null = 's1'): CacheEntry {
  return {
    key,
    status: 200,
    headers: { 'content-type': 'text/html' },
    body: Buffer.from('hello'),
    storedAt: now,
    expiresAt: now + 60_000,
    siteId,
  };
}

describe('ResponseCache CDN 统计与清除', () => {
  it('命中/未命中计数正确', () => {
    const c = new ResponseCache(10);
    const now = Date.now();
    c.set(entry('default|GET|/a', now), 60);
    expect(c.get('default|GET|/a', now + 1000)).not.toBeNull(); // hit
    expect(c.get('default|GET|/missing', now + 1000)).toBeNull(); // miss
    const s = c.stats();
    expect(s.hits).toBe(1);
    expect(s.misses).toBe(1);
    expect(s.currentEntries).toBe(1);
    expect(s.currentBytes).toBe(5);
  });

  it('条目维护 hitCount 与 lastHitAt', () => {
    const c = new ResponseCache(10);
    const now = Date.now();
    c.set(entry('k', now), 60);
    c.get('k', now + 1000);
    const e = c.get('k', now + 2000);
    expect(e?.hitCount).toBe(2);
    expect(e?.lastHitAt).toBe(now + 2000);
  });

  it('超限淘汰累加 evictions', () => {
    const c = new ResponseCache(2);
    const now = Date.now();
    c.set(entry('k1', now), 60);
    c.set(entry('k2', now), 60);
    c.set(entry('k3', now), 60); // 触发淘汰 k1
    expect(c.size).toBe(2);
    expect(c.stats().evictions).toBe(1);
  });

  it('过期条目按 miss 处理并清除', () => {
    const c = new ResponseCache(10);
    const now = Date.now();
    const e = entry('k', now);
    e.expiresAt = now + 1000; // 真正设置临近过期时间
    c.set(e, 60);
    expect(c.get('k', now + 2000)).toBeNull();
    expect(c.size).toBe(0);
  });

  it('purgeByPrefix 按站点前缀清除', () => {
    const c = new ResponseCache(10);
    const now = Date.now();
    c.set(entry('s1|GET|/a', now, 's1'), 60);
    c.set(entry('s1|GET|/b', now, 's1'), 60);
    c.set(entry('s2|GET|/c', now, 's2'), 60);
    expect(c.purgeByPrefix('s1|')).toBe(2);
    expect(c.size).toBe(1);
  });

  it('purgeByContains 按 URL 键片段清除', () => {
    const c = new ResponseCache(10);
    const now = Date.now();
    c.set(entry('s1|GET|/api/user', now, 's1'), 60);
    c.set(entry('s1|GET|/api/order', now, 's1'), 60);
    expect(c.purgeByContains('/api/user')).toBe(1);
    expect(c.size).toBe(1);
  });

  it('list 不含 body，但含 sizeBytes', () => {
    const c = new ResponseCache(10);
    c.set(entry('k', Date.now()), 60);
    const rows = c.list();
    expect(rows.length).toBe(1);
    expect('body' in rows[0]).toBe(false);
    expect(rows[0].sizeBytes).toBe(5);
  });

  it('isCacheableBody 支持可配上限', () => {
    const small = Buffer.alloc(100);
    expect(isCacheableBody(small, 50)).toBe(false);
    expect(isCacheableBody(small, 200)).toBe(true);
  });
});
