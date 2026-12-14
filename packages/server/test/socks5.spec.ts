import { describe, expect, it } from 'vitest';
import {
  parseGreeting,
  selectMethod,
  methodReply,
  parseRequest,
  reply as socksReply,
  CMD_CONNECT,
  METHOD_NO_AUTH,
  METHOD_NONE_ACCEPTABLE,
} from '../src/proxy/socks5';
import { resolveOriginalDst, hasOriginalDstSupport } from '../src/proxy/transparent';

describe('SOCKS5 握手解析', () => {
  it('解析 greeting（无认证方法）', () => {
    const g = parseGreeting(Buffer.from([0x05, 0x02, 0x00, 0x02]));
    expect(g).toEqual({ version: 5, methods: [0, 2] });
    expect(selectMethod(g!)).toBe(METHOD_NO_AUTH);
  });

  it('数据不足返回 null', () => {
    expect(parseGreeting(Buffer.from([0x05, 0x02, 0x00]))).toBeNull();
  });

  it('无可用方法返回 0xff', () => {
    const g = parseGreeting(Buffer.from([0x05, 0x01, 0x02]))!;
    expect(selectMethod(g)).toBe(METHOD_NONE_ACCEPTABLE);
    expect(Array.from(methodReply(METHOD_NONE_ACCEPTABLE))).toEqual([0x05, 0xff]);
  });

  it('解析 IPv4 CONNECT 请求', () => {
    // VER CMD RSV ATYP IPv4(8.8.8.8) PORT(443=0x01BB)
    const buf = Buffer.from([0x05, 0x01, 0x00, 0x01, 8, 8, 8, 8, 0x01, 0xbb]);
    expect(parseRequest(buf)).toEqual({ version: 5, cmd: CMD_CONNECT, host: '8.8.8.8', port: 443 });
  });

  it('解析域名 CONNECT 请求', () => {
    const domain = 'example.com';
    const buf = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
      Buffer.from(domain),
      Buffer.from([0x00, 0x50]), // 80
    ]);
    expect(parseRequest(buf)).toMatchObject({ host: domain, port: 80 });
  });

  it('解析 IPv6 CONNECT 请求', () => {
    const buf = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x04]),
      Buffer.from([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
      Buffer.from([0x01, 0xbb]),
    ]);
    expect(parseRequest(buf)).toMatchObject({ port: 443 });
    expect(parseRequest(buf)!.host).toContain(':');
  });

  it('非法 ATYP 返回 null', () => {
    expect(parseRequest(Buffer.from([0x05, 0x01, 0x00, 0x99, 0, 80]))).toBeNull();
  });

  it('reply 格式正确', () => {
    const r = socksReply(0x00);
    expect(r.length).toBe(10);
    expect(r[0]).toBe(0x05);
    expect(r[1]).toBe(0x00);
  });
});

describe('transparent 原始目标解析（优雅降级）', () => {
  it('无原生解析器时返回 null 且不报能力', () => {
    // 测试环境未注入 __rpplusOriginalDst
    expect(hasOriginalDstSupport()).toBe(false);
    expect(resolveOriginalDst(10)).toBeNull();
  });

  it('无效 fd 返回 null', () => {
    expect(resolveOriginalDst(undefined)).toBeNull();
    expect(resolveOriginalDst(-1)).toBeNull();
  });
});
