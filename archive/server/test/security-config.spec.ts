import { afterEach, describe, expect, it } from 'vitest';
import { normalizeCorsOrigins, normalizeTrustedProxies } from '../src/config/app-config.service';
import { isTrustedPeer, setTrustedProxies } from '../src/common/client-ip';

describe('normalizeCorsOrigins', () => {
  it('空值表示反射任意来源', () => {
    expect(normalizeCorsOrigins('')).toBe('');
    expect(normalizeCorsOrigins(null)).toBe('');
    expect(normalizeCorsOrigins('   ')).toBe('');
  });

  it('规范化并去重，去掉尾部斜杠', () => {
    expect(
      normalizeCorsOrigins('https://a.example.com/, http://b.example.com:8080,https://a.example.com'),
    ).toBe('https://a.example.com,http://b.example.com:8080');
  });

  it('拒绝通配符、路径、非 http(s) 协议', () => {
    expect(() => normalizeCorsOrigins('*')).toThrow();
    expect(() => normalizeCorsOrigins('https://a.com/path')).toThrow();
    expect(() => normalizeCorsOrigins('ftp://a.com')).toThrow();
    expect(() => normalizeCorsOrigins('not a url')).toThrow();
  });

  it('拒绝过多来源', () => {
    const many = Array.from({ length: 51 }, (_, i) => `https://a${i}.example.com`).join(',');
    expect(() => normalizeCorsOrigins(many)).toThrow(/最多/);
  });
});

describe('normalizeTrustedProxies', () => {
  it('空值表示沿用历史行为（本机+私网）', () => {
    expect(normalizeTrustedProxies('')).toBe('');
    expect(normalizeTrustedProxies(undefined)).toBe('');
  });

  it('校验 IP / CIDR 字符白名单，规整逗号空格', () => {
    expect(normalizeTrustedProxies(' 127.0.0.1 , 10.0.0.0/8 ,, ::1 ')).toBe('127.0.0.1,10.0.0.0/8,::1');
  });

  it('拒绝注入字符', () => {
    expect(() => normalizeTrustedProxies('127.0.0.1; rm -rf /')).toThrow();
    expect(() => normalizeTrustedProxies('127.0.0.1\nX-Evil: 1')).toThrow();
    expect(() => normalizeTrustedProxies('1.2.3.4/33')).not.toThrow(); // 位数校验交给解析层
  });
});

describe('setTrustedProxies 热更新', () => {
  afterEach(() => setTrustedProxies(''));

  it('设置白名单后只有列表内来源可信', () => {
    setTrustedProxies('10.0.0.0/8');
    expect(isTrustedPeer('10.1.2.3')).toBe(true);
    // 原本默认可信的 192.168 段现在不可信
    expect(isTrustedPeer('192.168.1.1')).toBe(false);
    expect(isTrustedPeer('127.0.0.1')).toBe(false);
  });

  it('清空后恢复历史行为（本机与私网可信）', () => {
    setTrustedProxies('10.0.0.0/8');
    expect(isTrustedPeer('192.168.1.1')).toBe(false);
    setTrustedProxies('');
    expect(isTrustedPeer('192.168.1.1')).toBe(true);
    expect(isTrustedPeer('127.0.0.1')).toBe(true);
    expect(isTrustedPeer('8.8.8.8')).toBe(false);
  });

  it('支持精确 IP 与 IPv6', () => {
    setTrustedProxies('203.0.113.5,::1');
    expect(isTrustedPeer('203.0.113.5')).toBe(true);
    expect(isTrustedPeer('203.0.113.6')).toBe(false);
    expect(isTrustedPeer('::1')).toBe(true);
  });
});
