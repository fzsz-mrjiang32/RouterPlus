import { describe, expect, it } from 'vitest';
import {
  buildPolicyCacheKey,
  normalizeAcceptLanguage,
  normalizeVaryMode,
  varyIsAcceptLanguageOnly,
} from '../src/proxy/cache-key';
import { ResponseCache, isCacheable, type CacheEntry } from '../src/proxy/response-cache';

describe('CDN 二期：Vary 策略', () => {
  it('normalizeVaryMode 非法值回退 strict', () => {
    expect(normalizeVaryMode('accept-language')).toBe('accept-language');
    expect(normalizeVaryMode('strict')).toBe('strict');
    expect(normalizeVaryMode('whatever')).toBe('strict');
    expect(normalizeVaryMode(null)).toBe('strict');
  });

  it('只有 Vary 恰好是 accept-language 才可放宽', () => {
    expect(varyIsAcceptLanguageOnly('accept-language')).toBe(true);
    expect(varyIsAcceptLanguageOnly('Accept-Language')).toBe(true);
    // 出现第二个变体维度就不可放宽（键里只带了语言，其余维度会串号）
    expect(varyIsAcceptLanguageOnly('accept-language, accept-encoding')).toBe(false);
    expect(varyIsAcceptLanguageOnly('*')).toBe(false);
    expect(varyIsAcceptLanguageOnly('')).toBe(false);
  });

  it('normalizeAcceptLanguage 取主语言标签', () => {
    expect(normalizeAcceptLanguage('zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh-cn');
    expect(normalizeAcceptLanguage('en')).toBe('en');
    expect(normalizeAcceptLanguage('')).toBe('');
  });

  it('accept-language 策略下语言进键，不同语言不共用缓存', () => {
    const zh = buildPolicyCacheKey('s1', 'GET', '/a', '?x=1', {
      queryMode: 'all',
      varyMode: 'accept-language',
      acceptLanguage: 'zh-CN,zh;q=0.9',
    });
    const en = buildPolicyCacheKey('s1', 'GET', '/a', '?x=1', {
      queryMode: 'all',
      varyMode: 'accept-language',
      acceptLanguage: 'en-US',
    });
    expect(zh).not.toBe(en);
    expect(zh).toContain('|lang=zh-cn');
    expect(en).toContain('|lang=en-us');
  });

  it('strict 策略下键里不带语言（与一期一致）', () => {
    const k = buildPolicyCacheKey('s1', 'GET', '/a', '', {
      queryMode: 'all',
      varyMode: 'strict',
      acceptLanguage: 'zh-CN',
    });
    expect(k).toBe('s1|GET|/a');
  });
});

describe('CDN 二期：isCacheable 的 Vary 放宽', () => {
  const headers = { 'content-type': 'text/html', vary: 'accept-language' };

  it('默认 strict：带 Vary 一律不缓存（一期行为不变）', () => {
    expect(isCacheable('GET', 200, headers)).toBe(false);
  });

  it('accept-language 策略：Vary 仅含 accept-language 时可缓存', () => {
    expect(isCacheable('GET', 200, headers, undefined, { varyMode: 'accept-language' })).toBe(true);
  });

  it('accept-language 策略：Vary 含其他维度仍不缓存', () => {
    const h = { 'content-type': 'text/html', vary: 'accept-language, accept-encoding' };
    expect(isCacheable('GET', 200, h, undefined, { varyMode: 'accept-language' })).toBe(false);
  });

  it('安全底线不变：带凭证的请求即使放宽 Vary 也不缓存', () => {
    expect(
      isCacheable('GET', 200, headers, { authorization: 'Bearer x' }, { varyMode: 'accept-language' }),
    ).toBe(false);
    expect(
      isCacheable('GET', 200, headers, { 'cache-control': 'no-store' }, { varyMode: 'accept-language' }),
    ).toBe(false);
  });
});

describe('CDN 二期：stale-while-revalidate', () => {
  function entry(key: string, now: number, ttl: number): CacheEntry {
    return {
      key,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('body'),
      storedAt: now,
      expiresAt: now + ttl * 1000,
      siteId: 's1',
    };
  }

  it('宽限期内过期条目返回 stale 标记，且只回一次', () => {
    const cache = new ResponseCache(10);
    const t0 = 1_000_000;
    cache.set(entry('k', t0, 10), 10, 30);
    // TTL 内：正常命中
    const fresh = cache.get('k', t0 + 5_000);
    expect(fresh).not.toBeNull();
    expect(fresh!.stale).toBeUndefined();
    // 过期但在宽限期内：回 stale
    const stale = cache.get('k', t0 + 15_000);
    expect(stale).not.toBeNull();
    expect(stale!.stale).toBe(true);
    // 已被删除 → 下一个请求回源
    expect(cache.get('k', t0 + 16_000)).toBeNull();
  });

  it('staleSeconds=0 时不保留宽限期（过期即 miss）', () => {
    const cache = new ResponseCache(10);
    const t0 = 1_000_000;
    cache.set(entry('k', t0, 10), 10);
    expect(cache.get('k', t0 + 11_000)).toBeNull();
  });

  it('超过宽限期后不再回 stale', () => {
    const cache = new ResponseCache(10);
    const t0 = 1_000_000;
    cache.set(entry('k', t0, 10), 10, 5);
    expect(cache.get('k', t0 + 20_000)).toBeNull();
  });

  it('stats 累计 staleHits，且不污染 hits', () => {
    const cache = new ResponseCache(10);
    const t0 = 1_000_000;
    cache.set(entry('k', t0, 10), 10, 30);
    cache.get('k', t0 + 2_000); // hit
    cache.get('k', t0 + 15_000); // stale
    const s = cache.stats();
    expect(s.hits).toBe(1);
    expect(s.staleHits).toBe(1);
    expect(s.misses).toBe(0);
  });

  it('delete 可主动删除条目（调用方 stale 后让位给回源）', () => {
    const cache = new ResponseCache(10);
    const t0 = 1_000_000;
    cache.set(entry('k', t0, 10), 10);
    expect(cache.delete('k')).toBe(true);
    expect(cache.delete('k')).toBe(false);
    expect(cache.size).toBe(0);
  });
});
