import { describe, expect, it } from 'vitest';
import { isLocalMachineIp, normalizeIp, listLocalMachineIps } from '../src/common/local-ip';

describe('normalizeIp', () => {
  it('剥离 IPv4-mapped 前缀', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIp('::FFFF:192.168.1.9')).toBe('192.168.1.9');
  });

  it('空值与非字符串返回空串', () => {
    expect(normalizeIp('')).toBe('');
    expect(normalizeIp(undefined)).toBe('');
    expect(normalizeIp(null)).toBe('');
  });
});

describe('isLocalMachineIp', () => {
  it('回环地址全部拦截', () => {
    expect(isLocalMachineIp('127.0.0.1')).toBe(true);
    expect(isLocalMachineIp('127.9.9.9')).toBe(true);
    expect(isLocalMachineIp('::1')).toBe(true);
    expect(isLocalMachineIp('::ffff:127.0.0.1')).toBe(true);
    expect(isLocalMachineIp('localhost')).toBe(true);
  });

  it('链路本地与本机内网 IP 拦截', () => {
    expect(isLocalMachineIp('169.254.1.1')).toBe(true);
    expect(isLocalMachineIp('fe80::1')).toBe(true);
    expect(isLocalMachineIp('10.0.0.5')).toBe(true);
    expect(isLocalMachineIp('192.168.1.20')).toBe(true);
    expect(isLocalMachineIp('172.20.0.3')).toBe(true);
  });

  it('公网 IP 不拦截（不误伤正常封禁）', () => {
    expect(isLocalMachineIp('8.8.8.8')).toBe(false);
    expect(isLocalMachineIp('1.2.3.4')).toBe(false);
    expect(isLocalMachineIp('2606:4700::1111')).toBe(false);
  });
});

describe('listLocalMachineIps', () => {
  it('至少包含回环地址', () => {
    const ips = listLocalMachineIps();
    expect(ips.length).toBeGreaterThan(0);
    expect(ips.some((ip) => ip.startsWith('127.'))).toBe(true);
  });
});
