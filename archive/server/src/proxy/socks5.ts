/**
 * SOCKS5 握手解析（纯函数，一期仅无认证 CONNECT）。
 *
 * 协议（RFC 1928 + RFC 1929 用户名/密码认证，v2.0.0-a14 二期）：
 *   Greeting : VER NMETHODS METHODS[1..255]
 *   Method   : VER METHOD  (0x00=NO AUTH / 0x02=USERNAME/PASSWORD)
 *   AuthReq  : VER 0x01 ULEN USER PLEN PASS  (RFC 1929，仅 method=0x02 时)
 *   AuthResp : VER STATUS (0x00=成功 / 0x01=失败)
 *   Request  : VER CMD RSV ATYP DST.ADDR DST.PORT
 *     ATYP 0x01=IPv4(4B) / 0x03=域名(1B len + N) / 0x04=IPv6(16B)
 *   Reply    : VER REP RSV ATYP BND.ADDR BND.PORT
 */

export const SOCKS5_VERSION = 0x05;
export const METHOD_NO_AUTH = 0x00;
export const METHOD_USERNAME_PASSWORD = 0x02;
export const METHOD_NONE_ACCEPTABLE = 0xff;
export const CMD_CONNECT = 0x01;
export const AUTH_VERSION = 0x01;
export const AUTH_STATUS_OK = 0x00;
export const AUTH_STATUS_FAIL = 0x01;

export interface Socks5Greeting {
  version: number;
  methods: number[];
}

export interface Socks5Request {
  version: number;
  cmd: number;
  host: string;
  port: number;
}

/** 解析 greeting；数据不足返回 null（调用方继续读） */
export function parseGreeting(buf: Buffer): Socks5Greeting | null {
  if (buf.length < 2) return null;
  const version = buf[0];
  const n = buf[1];
  if (buf.length < 2 + n) return null;
  const methods = Array.from(buf.subarray(2, 2 + n));
  return { version, methods };
}

/**
 * 选择认证方法。
 * - authRequired=true（配置了 RP_SOCKS5_USER/PASS）：必须走用户名/密码(0x02)，
 *   客户端不支持则 0xff 拒绝——绝不静默降级到无认证，避免认证被绕过。
 * - authRequired=false：走无认证(0x00)，兼容一期行为。
 */
export function selectMethod(greeting: Socks5Greeting, authRequired = false): number {
  if (greeting.version !== SOCKS5_VERSION) return METHOD_NONE_ACCEPTABLE;
  if (authRequired) {
    return greeting.methods.includes(METHOD_USERNAME_PASSWORD)
      ? METHOD_USERNAME_PASSWORD
      : METHOD_NONE_ACCEPTABLE;
  }
  return greeting.methods.includes(METHOD_NO_AUTH) ? METHOD_NO_AUTH : METHOD_NONE_ACCEPTABLE;
}

export function methodReply(method: number): Buffer {
  return Buffer.from([SOCKS5_VERSION, method]);
}

export interface Socks5Auth {
  username: string;
  password: string;
}

/** 解析 RFC 1929 认证请求；数据不足或格式错误返回 null（调用方继续读） */
export function parseAuthRequest(buf: Buffer): Socks5Auth | null {
  // VER(1) ULEN(1) USER(ULEN) PLEN(1) PASS(PLEN) —— 至少 4 字节
  if (buf.length < 4) return null;
  if (buf[0] !== AUTH_VERSION) return null;
  const uLen = buf[1];
  if (buf.length < 2 + uLen + 1) return null;
  const username = buf.subarray(2, 2 + uLen).toString('utf8');
  const pLenPos = 2 + uLen;
  const pLen = buf[pLenPos];
  if (buf.length < pLenPos + 1 + pLen) return null;
  const password = buf.subarray(pLenPos + 1, pLenPos + 1 + pLen).toString('utf8');
  return { username, password };
}

/** 认证响应：VER STATUS */
export function authReply(status: number): Buffer {
  return Buffer.from([AUTH_VERSION, status]);
}

/** 恒定时间比较凭证（避免时序侧信道）；长度不等也走完整比较 */
export function credentialsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  const max = Math.max(ba.length, bb.length, 1);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < max; i += 1) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** 校验认证请求是否匹配配置凭证（纯函数，可单测） */
export function verifyAuth(auth: Socks5Auth, user: string, pass: string): boolean {
  return credentialsEqual(auth.username, user) && credentialsEqual(auth.password, pass);
}

/** 解析 CONNECT 请求；数据不足或格式错误返回 null */
export function parseRequest(buf: Buffer): Socks5Request | null {
  if (buf.length < 5) return null; // VER CMD RSV ATYP + 至少端口低位
  const version = buf[0];
  const cmd = buf[1];
  const atyp = buf[3];
  let offset = 4;
  let host = '';
  if (atyp === 0x01) {
    // IPv4
    if (buf.length < 8) return null;
    host = Array.from(buf.subarray(offset, offset + 4)).join('.');
    offset += 4;
  } else if (atyp === 0x03) {
    // 域名
    const len = buf[offset];
    if (buf.length < offset + 1 + len + 2) return null;
    host = buf.subarray(offset + 1, offset + 1 + len).toString('utf8');
    offset += 1 + len;
  } else if (atyp === 0x04) {
    // IPv6
    if (buf.length < offset + 16 + 2) return null;
    const bytes = Array.from(buf.subarray(offset, offset + 16));
    host = formatIpv6(bytes);
    offset += 16;
  } else {
    return null;
  }
  const port = buf.readUInt16BE(offset);
  return { version, cmd, host, port };
}

/** SOCKS5 回复：VER REP RSV ATYP 0 0 0 0 PORT(2) */
export function reply(rep: number): Buffer {
  const out = Buffer.alloc(10);
  out[0] = SOCKS5_VERSION;
  out[1] = rep;
  out[2] = 0;
  out[3] = 0x01; // IPv4
  out.writeUInt16BE(0, 8);
  return out;
}

function formatIpv6(bytes: number[]): string {
  const groups: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(':');
}
