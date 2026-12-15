import { describe, expect, it } from 'vitest';
import { assertInScope, buildUpstreamUrl } from '../src/common/ssrf';

const BASE = 'https://s.boeyu.com';

describe('assertInScope / buildUpstreamUrl', () => {
  it('同域同前缀放行', () => {
    expect(assertInScope(BASE, 'https://s.boeyu.com/user/user/getUserStatus').host).toBe('s.boeyu.com');
  });

  it('相对路径正确拼到上游', () => {
    const u = buildUpstreamUrl(BASE, 'user/user/getUserStatus', 'a=1');
    expect(u.href).toBe('https://s.boeyu.com/user/user/getUserStatus?a=1');
  });

  it('拒绝换域名（SSRF）', () => {
    expect(() => assertInScope(BASE, 'https://evil.com/user/user/getUserStatus')).toThrow(/SSRF/);
  });

  it('拒绝换端口', () => {
    expect(() => assertInScope(BASE, 'https://s.boeyu.com:8443/user/user/getUserStatus')).toThrow(/SSRF/);
  });

  it('拒绝 ../ 跳出子路径前缀', () => {
    expect(() => assertInScope('https://s.boeyu.com/api/', 'https://s.boeyu.com/admin/x')).toThrow(/SSRF/);
  });

  it('允许 base 子路径下的请求', () => {
    const u = assertInScope('https://s.boeyu.com/api/', 'https://s.boeyu.com/api/user/1');
    expect(u.pathname).toBe('/api/user/1');
  });
});
