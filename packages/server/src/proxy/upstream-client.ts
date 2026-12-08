/**
 * 上游请求客户端（替代全局 fetch）。
 *
 * 为什么不用 fetch(undici)：undici 不暴露 DNS / TCP / TLS 的分阶段耗时，
 * 只能拿到"整个请求花了多久"。改用 node 原生 http/https 的 request 后，
 * 通过监听 socket 的 lookup / connect / secureConnect 事件即可精确打点，
 * 与 mitmproxy TUI、Chrome DevTools 的 waterfall 语义对齐。
 *
 * 注意：必须 `agent: false`。keep-alive 连接池会复用已建立的连接，
 * 第二个请求的 DNS/TCP/TLS 全部为 0ms，计时失去意义。
 */
import { request as httpRequest, type IncomingHttpHeaders, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { performance } from 'node:perf_hooks';

export interface UpstreamTiming {
  /** DNS 解析耗时（ms），IP 直连时为 0 */
  dnsMs: number;
  /** TCP 建连耗时（ms） */
  tcpMs: number;
  /** TLS 握手耗时（ms），http 请求为 0 */
  tlsMs: number;
  /** 请求发出 → 收到响应首字节（ms） */
  ttfbMs: number;
  /** 首字节 → 响应体接收完毕（ms） */
  downloadMs: number;
  /** 总耗时（ms） */
  totalMs: number;
}

export interface UpstreamResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** 对端 IP（IPv6 会带 ::ffff: 前缀，需归一化） */
  remoteIp: string | null;
  remotePort: number | null;
  /** 如 "1.1" */
  httpVersion: string;
  /** 如 "TLSv1.3"，http 为 null */
  tlsVersion: string | null;
  timing: UpstreamTiming;
}

export interface UpstreamRequestOptions {
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  timeoutMs: number;
  /** 保留 Host 透传时，TLS SNI 也用原始域名 */
  servername?: string;
  /** 响应体上限（字节）；超限即中断并报 EUPSTREAM_TOO_LARGE。默认 64MB（PROXY_MAX_RES_BYTES 可调） */
  maxBytes?: number;
}

/** 默认响应体上限：64MB（可用 PROXY_MAX_RES_BYTES 覆盖） */
function resLimit(): number {
  const n = Number(process.env.PROXY_MAX_RES_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 64 * 1024 * 1024;
}

/** 归一化对端地址：去掉 IPv4-mapped IPv6 前缀 */
function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return raw.replace(/^::ffff:/, '');
}

/**
 * 发起一次上游请求并采集完整网络层时间线。
 * 所有错误原样 reject（保留 code 字段），便于上层 classifyError 精确分类。
 */
export async function requestUpstream(url: URL, opts: UpstreamRequestOptions): Promise<UpstreamResponse> {
  const isHttps = url.protocol === 'https:';
  const doRequest = isHttps ? httpsRequest : httpRequest;

  return new Promise<UpstreamResponse>((resolve, reject) => {
    const t0 = performance.now();
    let dnsEnd = 0;
    let tcpEnd = 0;
    let tlsEnd = 0;
    let firstByteAt = 0;
    let socketRef: Socket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const fail = (e: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(e);
    };

    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: opts.method,
      headers: opts.headers,
      agent: false,
      servername: isHttps ? (opts.servername || url.hostname) : undefined,
    };

    let req: ClientRequest;
    try {
      req = doRequest(options, (res) => {
        firstByteAt = performance.now();
        const chunks: Buffer[] = [];
        let received = 0;
        const maxBytes = opts.maxBytes ?? resLimit();

        res.on('data', (c: Buffer) => {
          received += c.length;
          // 响应体超限：立刻断开并报错，防止把进程内存打爆（审计 H-3）
          if (received > maxBytes) {
            res.destroy(Object.assign(new Error(`upstream body exceeds ${maxBytes} bytes`), { code: 'EUPSTREAM_TOO_LARGE' }));
            return;
          }
          chunks.push(c);
        });
        res.on('error', (e) => fail(e));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimer();
          const ended = performance.now();

          // 计时换算：每一段都从"上一段结束点"开始，缺省时回退到 t0，
          // 这样 IP 直连（无 DNS）、http（无 TLS）也能得到正确的累计值。
          const dnsMs = dnsEnd ? Math.max(0, Math.round(dnsEnd - t0)) : 0;
          const tcpMs = tcpEnd ? Math.max(0, Math.round(tcpEnd - (dnsEnd || t0))) : 0;
          const tlsMs = isHttps && tlsEnd ? Math.max(0, Math.round(tlsEnd - (tcpEnd || t0))) : 0;
          const connectDone = tlsEnd || tcpEnd || t0;
          const ttfbMs = firstByteAt ? Math.max(0, Math.round(firstByteAt - connectDone)) : 0;
          const downloadMs = firstByteAt ? Math.max(0, Math.round(ended - firstByteAt)) : 0;
          const totalMs = Math.max(0, Math.round(ended - t0));

          const sock = socketRef ?? req.socket ?? null;
          const tlsVersion = isHttps ? ((sock as TLSSocket | null)?.getProtocol?.() ?? null) : null;

          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            remoteIp: normalizeIp(sock?.remoteAddress ?? null),
            remotePort: sock?.remotePort ?? null,
            httpVersion: res.httpVersion,
            tlsVersion,
            timing: { dnsMs, tcpMs, tlsMs, ttfbMs, downloadMs, totalMs },
          });
        });
      });
    } catch (e) {
      // 参数非法（如 hostname 为空）会同步抛出
      fail(e);
      return;
    }

    timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
    }, opts.timeoutMs);

    req.on('socket', (socket: Socket) => {
      socketRef = socket;
      // DNS：Node 的 dns.lookup 完成后触发 lookup 事件（IP 直连不会触发）
      socket.once('lookup', () => {
        dnsEnd = performance.now();
      });
      socket.once('connect', () => {
        tcpEnd = performance.now();
      });
      if (isHttps) {
        (socket as TLSSocket).once('secureConnect', () => {
          tlsEnd = performance.now();
        });
      }
    });

    req.on('error', (e) => fail(e));

    if (opts.body && opts.body.length) req.write(opts.body);
    req.end();
  });
}
