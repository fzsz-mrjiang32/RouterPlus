import { describe, expect, it } from 'vitest';
import { cidrMatch, cidrMatchAny, cidrToText, ipv4ToBigInt, ipv6ToBigInt, normalizeCidrText, parseCidr, stripMappedIpv4 } from '../src/common/cidr';

/** CIDR 边界单测（F10.22 / A.18-6）：/0、/32、/128、重叠段、host 位归一、IPv6 双栈、IPv4-mapped、非法输入不 throw */
describe('parseCidr / cidrMatch', () => {
  it('/0 命中该 family 全部地址', () => {
    const c4 = parseCidr('0.0.0.0/0');
    expect(c4).not.toBeNull();
    expect(cidrMatch('1.2.3.4', c4!)).toBe(true);
    expect(cidrMatch('203.0.113.9', c4!)).toBe(true);
    const c6 = parseCidr('::/0');
    expect(cidrMatch('2001:db8::1', c6!)).toBe(true);
    expect(cidrMatch('::1', c6!)).toBe(true);
  });

  it('/32 / /128 精确单 IP', () => {
    const c4 = parseCidr('10.0.0.5/32');
    expect(cidrMatch('10.0.0.5', c4!)).toBe(true);
    expect(cidrMatch('10.0.0.6', c4!)).toBe(false);
    const c6 = parseCidr('2001:db8::1/128');
    expect(cidrMatch('2001:db8::1', c6!)).toBe(true);
    expect(cidrMatch('2001:db8::2', c6!)).toBe(false);
  });

  it('裸 IP 视为 /32（v4）与 /128（v6）', () => {
    const c = parseCidr('192.168.1.7');
    expect(cidrMatch('192.168.1.7', c!)).toBe(true);
    expect(cidrMatch('192.168.1.8', c!)).toBe(false);
    const c6 = parseCidr('fe80::1');
    expect(cidrMatch('fe80::1', c6!)).toBe(true);
    expect(cidrMatch('fe80::2', c6!)).toBe(false);
  });

  it('段内匹配与段外不匹配', () => {
    const c = parseCidr('10.0.0.0/8');
    expect(cidrMatch('10.255.255.255', c!)).toBe(true);
    expect(cidrMatch('11.0.0.1', c!)).toBe(false);
    const c24 = parseCidr('203.0.113.0/24');
    expect(cidrMatch('203.0.113.200', c24!)).toBe(true);
    expect(cidrMatch('203.0.114.0', c24!)).toBe(false);
  });

  it('重叠段：任一命中即命中（不做最长前缀合并）', () => {
    const rules = [parseCidr('10.0.0.0/8')!, parseCidr('10.9.0.0/16')!];
    expect(cidrMatchAny('10.9.1.2', rules)).toBe(true);
    expect(cidrMatchAny('10.5.1.2', rules)).toBe(true);
    expect(cidrMatchAny('10.10.0.1', [rules[0]])).toBe(true);
    expect(cidrMatchAny('192.168.1.1', rules)).toBe(false);
  });

  it('host 位归一：10.0.0.1/8 ≡ 10.0.0.0/8', () => {
    expect(normalizeCidrText('10.0.0.1/8')).toBe('10.0.0.0/8');
    const c = parseCidr('10.9.9.9/8');
    expect(cidrMatch('10.1.2.3', c!)).toBe(true);
    expect(cidrMatch('11.1.2.3', c!)).toBe(false);
  });

  it('IPv4-mapped 归一（::ffff: 前缀剥离）', () => {
    expect(stripMappedIpv4('::ffff:1.2.3.4')).toBe('1.2.3.4');
    const c = parseCidr('10.0.0.0/8');
    expect(cidrMatch('::ffff:10.1.2.3', c!)).toBe(true);
    expect(cidrMatch('::ffff:11.1.2.3', c!)).toBe(false);
    // 映射地址作为 v6 段输入：可命中 v6 里覆盖映射区间的规则
    const mapped = parseCidr('::ffff:0:0/96');
    expect(cidrMatch('::ffff:8.8.8.8', mapped!)).toBe(true);
    expect(cidrMatch('2001:db8::1', mapped!)).toBe(false);
  });

  it('IPv6 双栈：:: 缩写、混合写法', () => {
    expect(ipv6ToBigInt('2001:db8::1')).not.toBeNull();
    const c = parseCidr('2001:db8::/32');
    expect(cidrMatch('2001:db8:a::1', c!)).toBe(true);
    expect(cidrMatch('2001:db9::1', c!)).toBe(false);
    const fc = parseCidr('fc00::/7');
    expect(cidrMatch('fd12:3456::1', fc!)).toBe(true);
    expect(cidrMatch('fe80::1', fc!)).toBe(false);
  });

  it('非法输入返回 null / false，不 throw', () => {
    expect(parseCidr('')).toBeNull();
    expect(parseCidr('not-an-ip')).toBeNull();
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('10.0.0.0/-1')).toBeNull();
    expect(parseCidr('10.0.0.0/abc')).toBeNull();
    expect(parseCidr('1.2.3.4.5/8')).toBeNull();
    expect(parseCidr('::gg::1')).toBeNull();
    expect(parseCidr(null)).toBeNull();
    expect(parseCidr(undefined)).toBeNull();
    expect(cidrMatch('garbage', parseCidr('10.0.0.0/8')!)).toBe(false);
    expect(cidrMatch('', parseCidr('10.0.0.0/8')!)).toBe(false);
    expect(cidrMatch(null, parseCidr('10.0.0.0/8')!)).toBe(false);
  });

  it('ipv4ToBigInt / ipv6ToBigInt 基础值与非法返回 null', () => {
    expect(ipv4ToBigInt('0.0.0.0')).toBe(0n);
    expect(ipv4ToBigInt('255.255.255.255')).toBe(4294967295n);
    expect(ipv4ToBigInt('256.0.0.1')).toBeNull();
    expect(ipv4ToBigInt('1.2.3')).toBeNull();
    expect(ipv6ToBigInt('::')).toBe(0n);
    expect(ipv6ToBigInt('::ffff:1.2.3.4')).not.toBeNull();
    expect(ipv6ToBigInt('1:2:3:4:5:6:7:8:9')).toBeNull();
  });

  it('cidrToText：canonical 输出（v4 归一 / v6 最长零段折叠）', () => {
    expect(cidrToText(parseCidr('10.0.0.1/8')!)).toBe('10.0.0.0/8');
    expect(cidrToText(parseCidr('2001:0db8:0000:0000:0000:0000:0000:0001/64')!)).toBe('2001:db8::/64');
    expect(cidrToText(parseCidr('fd12::/16')!)).toBe('fd12::/16');
  });
});
