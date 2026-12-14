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
  METHOD_USERNAME_PASSWORD,
  parseAuthRequest,
  authReply,
  verifyAuth,
  credentialsEqual,
  AUTH_STATUS_OK,
  AUTH_STATUS_FAIL,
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


describe('SOCKS5 用户名/密码认证（RFC 1929，v2.0.0-a14 二期）', () => {
  function authBuf(user: string, pass: string): Buffer {
    const u = Buffer.from(user, 'utf8');
    const p = Buffer.from(pass, 'utf8');
    return Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
  }

  it('要求认证时选 0x02，客户端不支持则 0xff（不静默降级）', () => {
    const g = parseGreeting(Buffer.from([0x05, 0x02, 0x00, 0x02]))!;
    expect(selectMethod(g, true)).toBe(METHOD_USERNAME_PASSWORD);
    const g2 = parseGreeting(Buffer.from([0x05, 0x01, 0x00]))!;
    expect(selectMethod(g2, true)).toBe(METHOD_NONE_ACCEPTABLE);
  });

  it('解析认证请求（含 UTF-8 用户名）', () => {
    expect(parseAuthRequest(authBuf('admin', 'p@ss'))).toEqual({ username: 'admin', password: 'p@ss' });
  });

  it('认证请求数据不足 / 版本错误返回 null', () => {
    expect(parseAuthRequest(Buffer.from([0x01, 0x03, 0x61]))).toBeNull();
    expect(parseAuthRequest(Buffer.from([0x02, 0x01, 0x61, 0x01, 0x62]))).toBeNull();
  });

  it('校验凭证正确/错误', () => {
    expect(verifyAuth({ username: 'admin', password: 'p@ss' }, 'admin', 'p@ss')).toBe(true);
    expect(verifyAuth({ username: 'admin', password: 'wrong' }, 'admin', 'p@ss')).toBe(false);
    expect(verifyAuth({ username: 'hacker', password: 'p@ss' }, 'admin', 'p@ss')).toBe(false);
  });

  it('认证响应 STATUS 字节', () => {
    expect(Array.from(authReply(AUTH_STATUS_OK))).toEqual([0x01, 0x00]);
    expect(Array.from(authReply(AUTH_STATUS_FAIL))).toEqual([0x01, 0x01]);
  });

  it('凭证比较长度不等也不提前返回（无时序侧信道差异）', () => {
    expect(credentialsEqual('a', 'aa')).toBe(false);
    expect(credentialsEqual('', '')).toBe(true);
    expect(credentialsEqual('admin', 'admin')).toBe(true);
  });
});
