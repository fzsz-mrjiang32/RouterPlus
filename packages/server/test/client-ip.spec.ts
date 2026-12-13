import { describe, expect, it, beforeEach } from 'vitest';
import type { Request } from 'express';
import { isPrivateIp, pickClientIp, setTrustedProxies } from '../src/common/client-ip';

/**
 * 客户端 IP 解析（v2.0.0-a8 修正）。
 *
 * 这条链路直接决定封禁 / 审计 / WAF 的对象，历史上只有内联逻辑没有专门测试。
 * 重点覆盖两类真实事故：
 *   1. 客户端伪造 XFF 最左值 → 旧实现（取 split(',')[0]）会把伪造 IP 当客户端；
 *   2. 链路中间有内网跳（frp / 内网 LB / 云厂商回源）→ 旧实现会显示内网 IP。
 */

function req(remote: string, headers: Record<string, string | string[]> = {}): Request {
  return {
    socket: { remoteAddress: remote },
    headers,
  } as unknown as Request;
}

beforeEach(() => {
  // 每个用例回到「未显式配置」的默认口径，避免相互污染
  setTrustedProxies(null);
});

describe('isPrivateIp：内网来源判定', () => {
  it('回环 / 私网 / 链路本地 / ULA 都算内网', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.9', '172.16.0.1', '172.31.255.1', '169.254.1.1', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('公网地址不算内网', () => {
    for (const ip of ['8.8.8.8', '203.0.113.7', '172.32.0.1', '1.1.1.1', '2001:4860:4860::8888']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('::ffff: 映射地址先剥前缀再判定', () => {
    expect(isPrivateIp('::ffff:192.168.1.5')).toBe(true);
    expect(isPrivateIp('::ffff:8.8.8.8')).toBe(false);
  });
});

describe('pickClientIp：对端不可信', () => {
  it('公网直连：取 socket 对端，忽略客户端自带的 XFF（防伪造）', () => {
    const r = req('203.0.113.7', { 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('无 socket 地址时返回 null', () => {
    expect(pickClientIp(req(''))).toBeNull();
  });
});

describe('pickClientIp：对端可信时的 XFF 解析', () => {
  it('单层反代：XFF 只有一个真实客户端', () => {
    const r = req('127.0.0.1', { 'x-forwarded-for': '203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('客户端伪造 XFF 最左值：反代追加真实 IP 后必须取真实 IP', () => {
    // 攻击者发 X-Forwarded-For: 1.1.1.1，nginx 用 $proxy_add_x_forwarded_for 追加 203.0.113.7
    const r = req('10.0.0.2', { 'x-forwarded-for': '1.1.1.1, 203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('链路中间有内网跳：跳过内网，取真正的那一跳', () => {
    // 典型：客户端 → 内网 LB(10.0.0.9) → 本机反代，XFF 里混了内网地址
    const r = req('127.0.0.1', { 'x-forwarded-for': '10.0.0.9, 203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('frp / 内网穿透：XFF 只有回环，如实返回（无从得知真实 IP，不编造）', () => {
    const r = req('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' });
    expect(pickClientIp(r)).toBe('127.0.0.1');
  });

  it('内网客户端经内网反代访问：全链可信时取最左（最接近客户端）', () => {
    const r = req('192.168.1.10', { 'x-forwarded-for': '192.168.1.50' });
    expect(pickClientIp(r)).toBe('192.168.1.50');
  });

  it('CDN 单值头优先于 XFF（CDN 边缘覆盖写入，不可伪造）', () => {
    const r = req('10.0.0.2', {
      'cf-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '1.1.1.1, 198.51.100.9',
    });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('CDN 单值头是内网值时忽略，继续看 XFF', () => {
    const r = req('10.0.0.2', {
      'cf-connecting-ip': '10.0.0.5',
      'x-forwarded-for': '203.0.113.7',
    });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('无 XFF 时回退 X-Real-Ip', () => {
    const r = req('127.0.0.1', { 'x-real-ip': '203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('XFF / X-Real-Ip 都没有时回退 socket 对端', () => {
    expect(pickClientIp(req('127.0.0.1'))).toBe('127.0.0.1');
  });

  it('XFF 数组形式（多值头）按链处理', () => {
    const r = req('127.0.0.1', { 'x-forwarded-for': ['1.1.1.1', '203.0.113.7'] });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('::ffff: 映射地址会被剥前缀', () => {
    const r = req('::ffff:127.0.0.1', { 'x-forwarded-for': '::ffff:203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });
});

describe('pickClientIp：显式 TRUSTED_PROXIES 白名单', () => {
  it('白名单外的来源即使在内网也不可信，忽略其 XFF', () => {
    setTrustedProxies('127.0.0.1');
    const r = req('10.0.0.2', { 'x-forwarded-for': '203.0.113.7' });
    expect(pickClientIp(r)).toBe('10.0.0.2');
  });

  it('白名单内的来源可信，按链解析', () => {
    setTrustedProxies('127.0.0.1,10.0.0.0/8');
    const r = req('10.0.0.2', { 'x-forwarded-for': '10.0.0.9, 203.0.113.7' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });

  it('把 CDN 段加入白名单后，多层链路也能拿到真实客户端', () => {
    setTrustedProxies('127.0.0.1,198.51.100.0/24');
    const r = req('127.0.0.1', { 'x-forwarded-for': '203.0.113.7, 198.51.100.9' });
    expect(pickClientIp(r)).toBe('203.0.113.7');
  });
});
