import { describe, expect, it } from 'vitest';
import {
  buildPolicyCacheKey,
  normalizeQueryMode,
  parseAllowlist,
  policyPath,
} from '../src/proxy/cache-key';

describe('CDN 策略化缓存键', () => {
  it('all 模式保留完整查询串', () => {
    expect(policyPath('/a', '?x=1&y=2', { queryMode: 'all' })).toBe('/a?x=1&y=2');
    expect(policyPath('/a', 'x=1', { queryMode: 'all' })).toBe('/a?x=1');
  });

  it('ignore 模式丢弃所有查询', () => {
    expect(policyPath('/a', '?x=1&y=2', { queryMode: 'ignore' })).toBe('/a');
  });

  it('allowlist 只保留指定参数并与顺序无关', () => {
    expect(policyPath('/a', '?page=2&utm=x&size=10', { queryMode: 'allowlist', queryAllow: 'page,size' })).toBe(
      '/a?page=2&size=10',
    );
    expect(policyPath('/a', '?size=10&page=2&utm=x', { queryMode: 'allowlist', queryAllow: 'page,size' })).toBe(
      '/a?page=2&size=10',
    );
  });

  it('allowlist 为空时等价于 ignore', () => {
    expect(policyPath('/a', '?x=1', { queryMode: 'allowlist', queryAllow: '' })).toBe('/a');
  });

  it('键包含 siteId + method，站点缺省用 default', () => {
    expect(buildPolicyCacheKey('s1', 'get', '/a', '?x=1', { queryMode: 'all' })).toBe('s1|GET|/a?x=1');
    expect(buildPolicyCacheKey(null, 'GET', '/a', '', { queryMode: 'all' })).toBe('default|GET|/a');
  });

  it('非法模式回退 all；allowlist 解析去空去重', () => {
    expect(normalizeQueryMode('bogus')).toBe('all');
    expect(normalizeQueryMode(undefined)).toBe('all');
    expect(parseAllowlist(' a, b ,,a ')).toEqual(['a', 'b']);
  });
});
