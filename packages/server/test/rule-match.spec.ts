import { describe, expect, it } from 'vitest';
import { globToRegExp, normalizePath } from '../src/common/path';
import { isRuleMatch } from '../src/common/rule-match';

describe('globToRegExp', () => {
  it('精确匹配路径', () => {
    expect(globToRegExp('user/user/userLogoutControl').test('user/user/userLogoutControl')).toBe(true);
  });

  it('* 可跨层级通配', () => {
    expect(globToRegExp('xxx/*').test('xxx/changeManageState')).toBe(true);
    expect(globToRegExp('user/*').test('user/user/getUserStatus')).toBe(true);
    expect(globToRegExp('user/*').test('deviceActionLog/insertDeviceActionLog')).toBe(false);
  });

  it('特殊字符被转义，不当作正则', () => {
    expect(globToRegExp('a.b').test('aXb')).toBe(false);
    expect(globToRegExp('a.b').test('a.b')).toBe(true);
  });
});

describe('normalizePath', () => {
  it('去掉前后斜杠', () => {
    expect(normalizePath('/user/user/getUserStatus/')).toBe('user/user/getUserStatus');
  });
});

describe('isRuleMatch', () => {
  const logout = { enabled: true, matchMethod: 'POST', matchPath: 'user/user/userLogoutControl' };

  it('方法与路径都命中', () => {
    expect(isRuleMatch(logout, 'POST', '/user/user/userLogoutControl')).toBe(true);
  });

  it('方法不命中则跳过', () => {
    expect(isRuleMatch(logout, 'GET', '/user/user/userLogoutControl')).toBe(false);
  });

  it('* 方法通配', () => {
    expect(isRuleMatch({ ...logout, matchMethod: '*' }, 'GET', 'user/user/userLogoutControl')).toBe(true);
  });

  it('禁用规则不参与匹配', () => {
    expect(isRuleMatch({ ...logout, enabled: false }, 'POST', 'user/user/userLogoutControl')).toBe(false);
  });

  it('逗号多值 GET,POST 命中其中任意一个', () => {
    const multi = { ...logout, matchMethod: 'GET,POST' };
    expect(isRuleMatch(multi, 'GET', 'user/user/userLogoutControl')).toBe(true);
    expect(isRuleMatch(multi, 'POST', 'user/user/userLogoutControl')).toBe(true);
    expect(isRuleMatch(multi, 'PUT', 'user/user/userLogoutControl')).toBe(false);
  });

  it('逗号多值大小写与空格不敏感', () => {
    const multi = { ...logout, matchMethod: ' get , post ' };
    expect(isRuleMatch(multi, 'GET', 'user/user/userLogoutControl')).toBe(true);
    expect(isRuleMatch(multi, 'POST', 'user/user/userLogoutControl')).toBe(true);
  });

  it('旧单值仍然兼容', () => {
    expect(isRuleMatch({ ...logout, matchMethod: 'GET' }, 'GET', 'user/user/userLogoutControl')).toBe(true);
    expect(isRuleMatch({ ...logout, matchMethod: 'GET' }, 'POST', 'user/user/userLogoutControl')).toBe(false);
    expect(isRuleMatch({ ...logout, matchMethod: null }, 'DELETE', 'user/user/userLogoutControl')).toBe(true);
  });
});
