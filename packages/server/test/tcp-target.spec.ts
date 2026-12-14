import { describe, expect, it } from 'vitest';
import { isPrivateTarget, isTargetAllowed, parseTcpAllowlist } from '../src/proxy/tcp-target';

describe('TCP 代理 SSRF 目标校验', () => {
  it('拦截环回/内网/元数据地址', () => {
    for (const h of ['127.0.0.1', 'localhost', '10.1.2.3', '192.168.1.1', '172.16.0.1', '169.254.169.254', '::1', '0.0.0.0']) {
      expect(isPrivateTarget(h), h).toBe(true);
    }
  });

  it('放行公网地址', () => {
    expect(isPrivateTarget('example.com')).toBe(false);
    expect(isPrivateTarget('8.8.8.8')).toBe(false);
    expect(isPrivateTarget('1.1.1.1')).toBe(false);
  });

  it('默认拒绝私网，端口非法也拒绝', () => {
    expect(isTargetAllowed('192.168.1.1', 80, [])).toBe(false);
    expect(isTargetAllowed('example.com', 0, [])).toBe(false);
    expect(isTargetAllowed('example.com', 70000, [])).toBe(false);
    expect(isTargetAllowed('example.com', 443, [])).toBe(true);
  });

  it('白名单精确 host 放行私网', () => {
    expect(isTargetAllowed('192.168.1.1', 80, ['192.168.1.1'])).toBe(true);
    expect(isTargetAllowed('192.168.1.1', 81, ['192.168.1.1:80'])).toBe(false);
    expect(isTargetAllowed('192.168.1.1', 80, ['192.168.1.1:80'])).toBe(true);
  });

  it('白名单 CIDR 放行网段', () => {
    expect(isTargetAllowed('10.0.0.5', 80, ['10.0.0.0/8'])).toBe(true);
    expect(isTargetAllowed('10.1.0.5', 80, ['10.0.0.0/16'])).toBe(false);
    expect(isTargetAllowed('172.16.5.5', 80, ['172.16.0.0/12'])).toBe(true);
  });

  it('白名单解析去空', () => {
    expect(parseTcpAllowlist(' a, b ,, c ')).toEqual(['a', 'b', 'c']);
    expect(parseTcpAllowlist(undefined)).toEqual([]);
  });
});
