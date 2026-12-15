import { describe, expect, it } from 'vitest';
import {
  MAX_CACHE_BODY_BYTES,
  ResponseCache,
  buildCacheKey,
  isCacheable,
  isCacheableBody,
} from '../src/proxy/response-cache';

function entry(key: string, ttlSeconds: number, now: number) {
  return {
    key,
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"ok":true}'),
    storedAt: now,
    expiresAt: now + ttlSeconds * 1000,
  };
}

describe('buildCacheKey', () => {
  it('包含站点 id + method + 完整 URL', () => {
    expect(buildCacheKey('site-1', 'get', 'https://a.com/x?y=1')).toBe('site-1|GET|https://a.com/x?y=1');
  });

  it('无站点时用 default 占位', () => {
    expect(buildCacheKey(null, 'GET', 'https://a.com/')).toBe('default|GET|https://a.com/');
  });
});

describe('isCacheable', () => {
  it('GET + 200 + 普通 JSON 可缓存', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'application/json' })).toBe(true);
  });

  it('非 GET 不缓存', () => {
    expect(isCacheable('POST', 200, { 'content-type': 'application/json' })).toBe(false);
  });

  it('非 200 不缓存', () => {
    expect(isCacheable('GET', 201, { 'content-type': 'application/json' })).toBe(false);
    expect(isCacheable('GET', 304, { 'content-type': 'application/json' })).toBe(false);
  });

  it('带 set-cookie 不缓存（避免串号）', () => {
    expect(isCacheable('GET', 200, { 'set-cookie': 'sid=abc' })).toBe(false);
  });

  it('流式 content-type 不缓存', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'text/event-stream' })).toBe(false);
    expect(isCacheable('GET', 200, { 'content-type': 'application/octet-stream' })).toBe(false);
  });
});

describe('isCacheableBody', () => {
  it('空 body 不缓存', () => {
    expect(isCacheableBody(Buffer.alloc(0))).toBe(false);
    expect(isCacheableBody(null)).toBe(false);
  });

  it('超过 512KB 不缓存', () => {
    expect(isCacheableBody(Buffer.alloc(MAX_CACHE_BODY_BYTES + 1))).toBe(false);
    expect(isCacheableBody(Buffer.alloc(MAX_CACHE_BODY_BYTES))).toBe(true);
  });
});

describe('ResponseCache', () => {
  it('命中未过期条目并刷新 LRU 顺序', () => {
    const cache = new ResponseCache(2);
    cache.set(entry('a', 10, 1000), 10);
    cache.set(entry('b', 10, 1000), 10);
    expect(cache.get('a', 2000)?.key).toBe('a');
    // a 被读过后变成最新，再插入 c 应淘汰 b
    cache.set(entry('c', 10, 2000), 10);
    expect(cache.get('a', 3000)?.key).toBe('a');
    expect(cache.get('b', 3000)).toBeNull();
    expect(cache.size).toBe(2);
  });

  it('过期条目返回 null 并被清理', () => {
    const cache = new ResponseCache();
    cache.set(entry('a', 5, 1000), 5);
    expect(cache.get('a', 10_000)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('ttl <= 0 不写入', () => {
    const cache = new ResponseCache();
    cache.set(entry('a', 0, 1000), 0);
    expect(cache.size).toBe(0);
  });
});
