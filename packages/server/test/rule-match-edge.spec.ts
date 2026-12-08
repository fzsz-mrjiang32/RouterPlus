import { describe, expect, it } from 'vitest';
import { globToRegExp, normalizePath, normalizeRulePattern } from '../src/common/path';
import { isRuleMatch } from '../src/common/rule-match';

/** F10.20 边界用例（架构 §A.16 表）：任何匹配行为变更必须先改本 spec 再改实现 */
describe('normalizePath 入参防护（缺陷 4）', () => {
  it('null / undefined / 非字符串返回空串，不 throw', () => {
    expect(normalizePath(null)).toBe('');
    expect(normalizePath(undefined)).toBe('');
    expect(normalizePath(42)).toBe('');
    expect(normalizePath({})).toBe('');
  });
});

describe('normalizeRulePattern：pattern 双侧归一化', () => {
  it('带前导斜杠的模式归一化为与请求路径同口径', () => {
    expect(normalizeRulePattern('/api/*')).toBe('api/*');
    expect(normalizeRulePattern('/')).toBe('');
    expect(normalizeRulePattern('api/*')).toBe('api/*'); // 存量写法不变
  });
});

describe('F10.20 缺陷 1：matchPath=/ 精确匹配根路径', () => {
  const root = { enabled: true, matchMethod: '*', matchPath: '/' };
  it('命中请求 / 与空路径', () => {
    expect(isRuleMatch(root, 'GET', '/')).toBe(true);
    expect(isRuleMatch(root, 'GET', '')).toBe(true);
  });
  it('不命中非根请求', () => {
    expect(isRuleMatch(root, 'GET', '/api/x')).toBe(false);
    expect(isRuleMatch(root, 'GET', '/api')).toBe(false);
  });
});

describe('F10.20 缺陷 2：带前导斜杠前缀命中', () => {
  const rule = { enabled: true, matchMethod: '*', matchPath: '/api/*' };
  it('命中 /api/* 下的请求', () => {
    expect(isRuleMatch(rule, 'GET', '/api/user/info')).toBe(true);
    expect(isRuleMatch(rule, 'GET', 'api/user/info')).toBe(true); // 请求路径不带斜杠同样命中
  });
  it('不命中其它前缀', () => {
    expect(isRuleMatch(rule, 'GET', '/web/index')).toBe(false);
  });
});

describe('v0.10.1 修正：空/空白模式 = 根路径（不再通配）', () => {
  // v0.10.0 前端保存前剥掉前导斜杠，用户输入 "/" 落库成 ""，被当成通配 → 根目录规则变全局拦截。
  // 现在空值一律按根路径处理，通配请显式写 /*。
  it('空串与空白串只命中根路径', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '' }, 'GET', '/')).toBe(true);
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '   ' }, 'POST', '')).toBe(true);
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '' }, 'GET', '/any/path')).toBe(false);
  });

  it('通配必须显式写 /*', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '/*' }, 'GET', '/any/path')).toBe(true);
  });
});

describe('存量写法回归（零行为变化）', () => {
  it('api/* 不带前导斜杠照常命中', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: 'POST', matchPath: 'api/*' }, 'POST', '/api/x')).toBe(true);
    expect(isRuleMatch({ enabled: true, matchMethod: 'POST', matchPath: 'api/*' }, 'POST', '/web/x')).toBe(false);
  });

  it('多级前缀精确路径照常', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: 'user/user/userLogoutControl' }, 'POST', '/user/user/userLogoutControl')).toBe(true);
  });

  it('? 单字符通配回归', () => {
    expect(globToRegExp('a?c').test('abc')).toBe(true);
    expect(globToRegExp('a?c').test('abbc')).toBe(false);
  });

  it('大小写沿用既有 i 标志', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: 'API/*' }, 'GET', '/api/info')).toBe(true);
  });

  it('方法通配与禁用语义不变', () => {
    expect(isRuleMatch({ enabled: true, matchMethod: null, matchPath: 'a' }, 'GET', '/a')).toBe(true);
    expect(isRuleMatch({ enabled: false, matchMethod: '*', matchPath: '*' }, 'GET', '/a')).toBe(false);
  });
});

describe('通配与查询串语义', () => {
  it('/* 命中所有请求（归一化为 *）', () => {
    const all = { enabled: true, matchMethod: '*', matchPath: '/*' };
    expect(isRuleMatch(all, 'GET', '/')).toBe(true);
    expect(isRuleMatch(all, 'GET', '/api/x')).toBe(true);
    expect(isRuleMatch(all, 'GET', '')).toBe(true);
  });

  it('查询串剥离由 proxy 层完成：传 pathOnly（无 ? 后内容）匹配', () => {
    // /api/x?deviceId=1 在中间件已剥成 pathOnly='api/x'，这里锁定该口径
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: 'api/x' }, 'GET', 'api/x')).toBe(true);
    expect(globToRegExp('api/x').test('api/x?deviceId=1')).toBe(false); // 引擎本身不见查询串
  });

  it('rawPath=null 不 throw 且按空路径处理（缺陷 4）', () => {
    expect(() => isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '/' }, 'GET', null as never)).not.toThrow();
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: '/' }, 'GET', null as never)).toBe(true);
    expect(isRuleMatch({ enabled: true, matchMethod: '*', matchPath: 'api/*' }, 'GET', null as never)).toBe(false);
  });
});
