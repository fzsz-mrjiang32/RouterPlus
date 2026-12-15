import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import type { WsTapPair } from './ws-frames';

/**
 * WebSocket 升级处理工具（一期：TCP 级字节透传，不解析帧）。
 *
 * 安全边界：只转发升级请求与双向字节流，不做帧级内容过滤。
 * 头改写只删/改白名单字段，禁止 CRLF 注入。
 */

/** 构造一段 HTTP/1.1 响应并写回 socket 后关闭 */
export function writeHttpResponse(socket: Duplex, status: number, reason: string, headers: Record<string, string>, body = ''): void {
  const lines = [`HTTP/1.1 ${status} ${reason}`];
  for (const [k, v] of Object.entries(headers)) {
    // 防止头注入：值里出现 CR/LF 直接丢弃该头
    if (/[\r\n]/.test(v)) continue;
    lines.push(`${k}: ${v}`);
  }
  lines.push('Connection: close');
  if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
  lines.push('', '');
  try {
    socket.end(lines.join('\r\n') + body);
  } catch {
    try { socket.destroy(); } catch { /* 忽略 */ }
  }
}

/** deny/block：403 + JSON 提示 */
export function writeDeny(socket: Duplex): void {
  writeHttpResponse(socket, 403, 'Forbidden', { 'content-type': 'application/json; charset=utf-8' }, '{"msg":"blocked"}');
}

/** redirect：301/302 + Location */
export function writeRedirect(socket: Duplex, status: 301 | 302 | 307 | 308, location: string): void {
  if (/[\r\n]/.test(location)) {
    writeHttpResponse(socket, 400, 'Bad Request', {}, 'invalid location');
    return;
  }
  writeHttpResponse(socket, status, 'Found', { location }, '');
}

/** 握手期 mock：Worker 返回的响应（status/headers/body）直接作为升级请求的 HTTP 响应 */
export function writeMock(socket: Duplex, status: number, headers: Record<string, string>, body: string): void {
  writeHttpResponse(socket, status >= 100 && status <= 599 ? status : 200, 'OK', headers, body);
}

/** 需要清洗/禁止透传的逐跳头（hop-by-hop） */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/**
 * 清洗升级请求头：去掉逐跳头（node 会自行处理 upgrade/connection），
 * 保留 host / sec-websocket-* / 自定义头。改写由调用方在传入前完成。
 */
export function sanitizeUpgradeHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

export interface TunnelResult {
  /** 上游返回的非 101 状态码（失败时） */
  upstreamStatus?: number;
}

/**
 * 把客户端升级请求转发到上游 WS 服务，成功后双向字节透传。
 * - 上游回 101 + upgrade 事件：拿到上游 socket，两路 pipe；
 * - 上游非 101：回写客户端相同状态码并断开；
 * - 任一方 close/error：销毁对端；空闲超时断开。
 */
export function tunnelUpgrade(
  clientSocket: Duplex,
  upstreamUrl: URL,
  headers: Record<string, string | string[]>,
  idleTimeoutMs: number,
  tap?: WsTapPair,
): Promise<TunnelResult> {
  return new Promise((resolve) => {
    let settled = false;
    let upstream: Duplex | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const resetIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { clientSocket.destroy(); } catch { /* 忽略 */ }
        try { upstream?.destroy(); } catch { /* 忽略 */ }
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const isTls = upstreamUrl.protocol === 'wss:';
    const reqFn = isTls ? httpsRequest : httpRequest;
    const req = reqFn(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port ? Number(upstreamUrl.port) : isTls ? 443 : 80,
        path: upstreamUrl.pathname + upstreamUrl.search,
        method: 'GET',
        headers,
      },
    );

    req.on('response', (res) => {
      // 上游未升级：回写状态码
      const status = res.statusCode ?? 502;
      if (!settled) {
        settled = true;
        writeHttpResponse(clientSocket, status, 'Bad Gateway', {}, '');
        resolve({ upstreamStatus: status });
      }
      res.resume();
    });

    req.on('upgrade', (res, socket, head) => {
      if (settled) { socket.destroy(); return; }
      settled = true;
      upstream = socket;
      // 回写 101 给客户端（沿用上游的 sec-websocket-accept 等关键头）
      const respLines = ['HTTP/1.1 101 Switching Protocols'];
      for (const key of ['upgrade', 'connection', 'sec-websocket-accept', 'sec-websocket-protocol']) {
        const v = res.headers[key];
        if (typeof v === 'string' && !/[\r\n]/.test(v)) respLines.push(`${key}: ${v}`);
      }
      respLines.push('', '');
      try {
        clientSocket.write(respLines.join('\r\n'));
        if (head && head.length) {
          clientSocket.write(head);
          // 上游在 101 之后紧跟的首批帧（head）也要计入 u2c 统计
          tap?.u2c.push(head);
        }
      } catch {
        socket.destroy();
        clientSocket.destroy();
        return;
      }

      const cleanup = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        try { clientSocket.destroy(); } catch { /* 忽略 */ }
        try { socket.destroy(); } catch { /* 忽略 */ }
      };
      clientSocket.on('data', resetIdle);
      socket.on('data', resetIdle);
      // 二期帧级观测：旁挂 data 监听器只读字节，pipe 透传语义完全不变
      if (tap) {
        clientSocket.on('data', (chunk: Buffer) => tap.c2u.push(chunk));
        socket.on('data', (chunk: Buffer) => tap.u2c.push(chunk));
      }
      clientSocket.on('close', () => { try { socket.destroy(); } catch { /* 忽略 */ } });
      socket.on('close', () => { try { clientSocket.destroy(); } catch { /* 忽略 */ } });
      clientSocket.on('error', cleanup);
      socket.on('error', cleanup);
      clientSocket.pipe(socket);
      socket.pipe(clientSocket);
      resetIdle();
      resolve({});
    });

    req.on('error', () => {
      if (!settled) {
        settled = true;
        writeHttpResponse(clientSocket, 502, 'Bad Gateway', {}, '');
        resolve({ upstreamStatus: 502 });
      }
    });

    req.end();
  });
}

/** 解析上游 WS URL；非法返回 null */
export function parseUpstreamWs(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
    return u;
  } catch {
    return null;
  }
}
