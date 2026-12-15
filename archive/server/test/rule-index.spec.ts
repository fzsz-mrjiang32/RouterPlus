import { beforeAll, describe, expect, it } from 'vitest';
import { clearGlobCache } from '../src/common/path';
import { isRuleMatch } from '../src/common/rule-match';
import { buildRuleIndex } from '../src/common/rule-index';

/**
 * v2.0.0-a3：索引匹配必须与旧 isRuleMatch 逐条等价（行为不变），
 * 且精确路径走 O(1) Map、不产生正则。
 */
const RULES = [
  { id: 'root', matchPath: '/', matchMethod: '*', enabled: true },
  { id: 'exact-users', matchPath: '/api/users', matchMethod: 'GET', enabled: true },
  { id: 'exact-multi', matchPath: '/api/order', matchMethod: 'GET,POST', enabled: true },
  { id: 'glob-api', matchPath: '/api/*', matchMethod: '*', enabled: true },
  { id: 'glob-suffix', matchPath: '*.json', matchMethod: 'GET', enabled: true },
  { id: 'disabled', matchPath: '/api/users', matchMethod: 'GET', enabled: false },
  { id: 'empty-method', matchPath: '/health', matchMethod: '', enabled: true },
  { id: 'star-path', matchPath: '*', matchMethod: '*', enabled: true },
];

const CASES: Array<[string, string]> = [
  ['GET', '/'],
  ['POST', '/'],
  ['GET', '/api/users'],
  ['POST', '/api/users'],
  ['GET', '/api/order'],
  ['PUT', '/api/order'],
  ['GET', '/api/v1/users/42'],
  ['GET', '/static/app.json'],
  ['POST', '/static/app.json'],
  ['GET', '/health'],
  ['GET', '/anything/at/all'],
];

describe('规则索引与 isRuleMatch 行为一致', () => {
  beforeAll(() => clearGlobCache());

  it('matchAll 结果与逐条 filter 完全一致（含顺序）', () => {
    const index = buildRuleIndex(RULES);
    for (const [method, path] of CASES) {
      const expected = RULES.filter((r) => isRuleMatch(r, method, path));
      const actual = index.matchAll(method, path);
      expect(actual.map((r) => r.id), `${method} ${path}`).toEqual(expected.map((r) => r.id));
    }
  });

  it('match 返回首条命中，与 matchAll[0] 一致', () => {
    const index = buildRuleIndex(RULES);
    for (const [method, path] of CASES) {
      expect(index.match(method, path)?.id ?? null, `${method} ${path}`).toBe(
        RULES.find((r) => isRuleMatch(r, method, path))?.id ?? null,
      );
    }
  });

  it('精确路径与通配分组正确', () => {
    const index = buildRuleIndex(RULES);
    // root(/) + exact-users + exact-multi + disabled + empty-method(/health) = 4条启用精确 + 3条 glob
    expect(index.stats).toEqual({ exactPaths: 4, globs: 3 });
  });

  it('空方法按通配处理（与 isRuleMatch 同口径）', () => {
    const index = buildRuleIndex([{ matchPath: '/health', matchMethod: '', enabled: true }]);
    expect(index.match('DELETE', '/health')).not.toBeNull();
    expect(index.match('GET', '/health')).not.toBeNull();
  });

  it('禁用规则不入索引', () => {
    const index = buildRuleIndex([{ matchPath: '/x', matchMethod: '*', enabled: false }]);
    expect(index.matchAll('GET', '/x')).toEqual([]);
  });
});
