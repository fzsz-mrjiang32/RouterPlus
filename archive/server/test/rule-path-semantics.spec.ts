import { describe, expect, it } from 'vitest';
import { normalizeRulePath } from '../src/common/path';
import { isRuleMatch } from '../src/common/rule-match';

/**
 * v0.10.1 规则路径语义契约：
 * 1. 落库路径一律带前导斜杠（normalizeRulePath 只补齐、不剥离）
 * 2. 匹配语义：/ = 仅根路径；/api/* = 通配；/foo = 精确
 * 3. 空路径绝不再当通配（v0.10.0 的根目录规则消失事故）
 */
describe('normalizeRulePath 落库归一化', () => {
  it('已有前导斜杠保持不变', () => {
    expect(normalizeRulePath('/api/*')).toBe('/api/*');
    expect(normalizeRulePath('/')).toBe('/');
  });

  it('缺失前导斜杠补齐（协议种子 / 脚本导入的老写法）', () => {
    expect(normalizeRulePath('user/user/getUserStrategy')).toBe('/user/user/getUserStrategy');
    expect(normalizeRulePath('boeyuLog*')).toBe('/boeyuLog*');
    expect(normalizeRulePath('*')).toBe('/*');
  });

  it('空值与非法类型按根路径处理，不再解释成通配', () => {
    expect(normalizeRulePath('')).toBe('/');
    expect(normalizeRulePath('   ')).toBe('/');
    expect(normalizeRulePath(null)).toBe('/');
    expect(normalizeRulePath(undefined)).toBe('/');
    expect(normalizeRulePath(42)).toBe('/');
  });

  it('两侧空白被裁掉', () => {
    expect(normalizeRulePath('  /api/*  ')).toBe('/api/*');
  });
});

describe('isRuleMatch 路径语义', () => {
  const root = { matchPath: '/', enabled: true };
  const wildcard = { matchPath: '/*', enabled: true };
  const prefix = { matchPath: '/api/*', enabled: true };
  const exact = { matchPath: '/foo', enabled: true };

  it('根路径规则只匹配根路径（回归：曾被当成全局通配）', () => {
    expect(isRuleMatch(root, 'GET', '/')).toBe(true);
    expect(isRuleMatch(root, 'GET', '')).toBe(true);
    expect(isRuleMatch(root, 'GET', '/a')).toBe(false);
    expect(isRuleMatch(root, 'GET', '/a/b')).toBe(false);
  });

  it('空路径与 / 等价，不再命中所有请求', () => {
    expect(isRuleMatch({ matchPath: '', enabled: true }, 'GET', '/')).toBe(true);
    expect(isRuleMatch({ matchPath: '', enabled: true }, 'GET', '/a')).toBe(false);
  });

  it('/* 是显式通配', () => {
    expect(isRuleMatch(wildcard, 'GET', '/')).toBe(true);
    expect(isRuleMatch(wildcard, 'GET', '/a/b/c')).toBe(true);
  });

  it('* 老写法仍等价于通配（兼容存量）', () => {
    expect(isRuleMatch({ matchPath: '*', enabled: true }, 'GET', '/a/b')).toBe(true);
  });

  it('前缀通配带不带前导斜杠结果一致', () => {
    expect(isRuleMatch(prefix, 'GET', '/api/users')).toBe(true);
    expect(isRuleMatch({ matchPath: 'api/*', enabled: true }, 'GET', '/api/users')).toBe(true);
    expect(isRuleMatch(prefix, 'GET', '/apix')).toBe(false);
  });

  it('精确匹配只命中完全相同的路径', () => {
    expect(isRuleMatch(exact, 'GET', '/foo')).toBe(true);
    expect(isRuleMatch(exact, 'GET', '/foo/bar')).toBe(false);
    expect(isRuleMatch(exact, 'GET', '/foobar')).toBe(false);
  });

  it('? 通配单字符', () => {
    const one = { matchPath: '/a?c', enabled: true };
    expect(isRuleMatch(one, 'GET', '/abc')).toBe(true);
    expect(isRuleMatch(one, 'GET', '/ac')).toBe(false);
  });
});
