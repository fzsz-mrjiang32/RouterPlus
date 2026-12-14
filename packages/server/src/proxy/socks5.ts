/**
 * SOCKS5 握手解析（纯函数，一期仅无认证 CONNECT）。
 *
 * 协议（RFC 1928）：
 *   Greeting : VER NMETHODS METHODS[1..255]
 *   Method   : VER METHOD  (0x00 = NO AUTH)
 *   Request  : VER CMD RSV ATYP DST.ADDR DST.PORT
 *     ATYP 0x01=IPv4(4B) / 0x03=域名(1B len + N) / 0x04=IPv6(16B)
 *   Reply    : VER REP RSV ATYP BND.ADDR BND.PORT
 */

export const SOCKS5_VERSION = 0x05;
export const METHOD_NO_AUTH = 0x00;
export const METHOD_NONE_ACCEPTABLE = 0xff;
export const CMD_CONNECT = 0x01;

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

/** 选择方法：支持无认证则返回 0x00，否则 0xff */
export function selectMethod(greeting: Socks5Greeting): number {
  if (greeting.version !== SOCKS5_VERSION) return METHOD_NONE_ACCEPTABLE;
  return greeting.methods.includes(METHOD_NO_AUTH) ? METHOD_NO_AUTH : METHOD_NONE_ACCEPTABLE;
}

export function methodReply(method: number): Buffer {
  return Buffer.from([SOCKS5_VERSION, method]);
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
