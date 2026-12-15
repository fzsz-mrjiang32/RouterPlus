/**
 * 上游请求客户端（替代全局 fetch）。
 *
 * 为什么不用 fetch(undici)：undici 不暴露 DNS / TCP / TLS 的分阶段耗时，
 * 只能拿到"整个请求花了多久"。改用 node 原生 http/https 的 request 后，
 * 通过监听 socket 的 lookup / connect / secureConnect 事件即可精确打点，
 * 与 mitmproxy TUI、Chrome DevTools 的 waterfall 语义对齐。
 *
 * v0.11.8 两条重要变更：
 *
 * 1) **连接复用**（此前 `agent: false`，每个请求一次完整 TCP+TLS 握手）。
 *    现在按 host:port 走 keep-alive 池。复用连接上不会再触发
 *    lookup / connect / secureConnect，所以 dnsMs / tcpMs / tlsMs 天然为 0；
 *    为了不把"0ms"误读成"握手极快"，额外返回 `reused` 标记，
 *    落库后前端显示「复用连接」而不是三个 0。
 *
 * 2) **流式上游**（`requestUpstreamStream`）。旧实现必须把整个响应体收进内存
 *    才能返回，导致 SSE / 大文件 / 分块响应全部不可用（超过 64MB 硬上限一律 502）。
 *    流式接口直接把 IncomingMessage 交出去由调用方 pipe，计时在传输结束后结算。
 */
import {
  request as httpRequest,
  Agent as HttpAgent,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ClientRequest,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { performance } from 'node:perf_hooks';

export interface UpstreamTiming {
  /** DNS 解析耗时（ms），IP 直连或连接复用时为 0 */
  dnsMs: number;
  /** TCP 建连耗时（ms），连接复用时为 0 */
  tcpMs: number;
  /** TLS 握手耗时（ms），http 请求或连接复用时为 0 */
  tlsMs: number;
  /** 请求发出 → 收到响应首字节（ms） */
  ttfbMs: number;
  /** 首字节 → 响应体接收完毕（ms） */
  downloadMs: number;
  /** 总耗时（ms） */
  totalMs: number;
}

/** 连接复用池：按 host:port 由 Agent 内部管理 */
const httpAgent = new HttpAgent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  keepAliveMsecs: 15_000,
  timeout: 60_000,
});

const httpsAgent = new HttpsAgent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  keepAliveMsecs: 15_000,
  timeout: 60_000,
});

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
  /** 是否复用了 keep-alive 连接（复用时 dns/tcp/tls 恒为 0，不代表握手耗时） */
  reused: boolean;
  timing: UpstreamTiming;
}

/** 流式响应：body 未被读取，调用方负责 pipe，结束后从 timing 取耗时 */
export interface UpstreamStreamResponse {
  status: number;
  headers: IncomingHttpHeaders;
  stream: IncomingMessage;
  remoteIp: string | null;
  remotePort: number | null;
  httpVersion: string;
  tlsVersion: string | null;
  reused: boolean;
  /** 传输结束（end / close / error / abort）后 resolve，绝不 reject */
  timing: Promise<UpstreamTiming>;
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
  /** 客户端断开时中断上游请求（流式与非流式都支持） */
  signal?: AbortSignal;
  /** 空闲超时（ms）：仅流式模式生效，长时间无新数据才断开，避免大文件被总时长卡死 */
  idleTimeoutMs?: number;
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

/** 客户端中断时抛出的错误，code 固定便于上层分类 */
export function clientAbortError(): NodeJS.ErrnoException {
  return Object.assign(new Error('client aborted'), {
    code: 'ECLIENT_ABORTED',
  });
}

interface ConnectionState {
  t0: number;
  dnsEnd: number;
  tcpEnd: number;
  tlsEnd: number;
  firstByteAt: number;
  reused: boolean;
  socketRef: Socket | null;
}

/**
 * 绑定 socket 事件打点。
 * 复用连接上不会触发 lookup / connect / secureConnect，此时三个字段保持 0，
 * 由 `reused` 标记区分「复用连接」与「真的很快」。
 */
function bindSocketTiming(req: ClientRequest, state: ConnectionState, isHttps: boolean): void {
  req.on('socket', (socket: Socket) => {
    state.socketRef = socket;
    if (req.reusedSocket) state.reused = true;
    socket.once('lookup', () => {
      state.dnsEnd = performance.now();
    });
    socket.once('connect', () => {
      state.tcpEnd = performance.now();
    });
    if (isHttps) {
      (socket as TLSSocket).once('secureConnect', () => {
        state.tlsEnd = performance.now();
      });
    }
  });
}

/** 按打点结果换算各阶段耗时 */
function computeTiming(state: ConnectionState, isHttps: boolean, endedAt: number): UpstreamTiming {
  const { t0, dnsEnd, tcpEnd, tlsEnd, firstByteAt } = state;
  const dnsMs = dnsEnd ? Math.max(0, Math.round(dnsEnd - t0)) : 0;
  const tcpMs = tcpEnd ? Math.max(0, Math.round(tcpEnd - (dnsEnd || t0))) : 0;
  const tlsMs = isHttps && tlsEnd ? Math.max(0, Math.round(tlsEnd - (tcpEnd || t0))) : 0;
  const connectDone = tlsEnd || tcpEnd || t0;
  const ttfbMs = firstByteAt ? Math.max(0, Math.round(firstByteAt - connectDone)) : 0;
  const downloadMs = firstByteAt ? Math.max(0, Math.round(endedAt - firstByteAt)) : 0;
  const totalMs = Math.max(0, Math.round(endedAt - t0));
  return { dnsMs, tcpMs, tlsMs, ttfbMs, downloadMs, totalMs };
}

/** 统一的 request 参数构造（keep-alive 池由 agent 承担复用） */
function buildOptions(url: URL, opts: UpstreamRequestOptions): RequestOptions & { servername?: string } {
  const isHttps = url.protocol === 'https:';
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (isHttps ? '443' : '80'),
    path: url.pathname + url.search,
    method: opts.method,
    headers: opts.headers,
    agent: isHttps ? httpsAgent : httpAgent,
    servername: isHttps ? opts.servername || url.hostname : undefined,
  };
}

/**
 * 发起一次上游请求并采集完整网络层时间线（缓冲模式）。
 * 所有错误原样 reject（保留 code 字段），便于上层 classifyError 精确分类。
 */
export async function requestUpstream(url: URL, opts: UpstreamRequestOptions): Promise<UpstreamResponse> {
  const isHttps = url.protocol === 'https:';
  const doRequest = isHttps ? httpsRequest : httpRequest;

  return new Promise<UpstreamResponse>((resolve, reject) => {
    const state: ConnectionState = {
      t0: performance.now(),
      dnsEnd: 0,
      tcpEnd: 0,
      tlsEnd: 0,
      firstByteAt: 0,
      reused: false,
      socketRef: null,
    };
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

    let req: ClientRequest;
    try {
      req = doRequest(buildOptions(url, opts), (res) => {
        state.firstByteAt = performance.now();
        const chunks: Buffer[] = [];
        let received = 0;
        const maxBytes = opts.maxBytes ?? resLimit();

        res.on('data', (c: Buffer) => {
          received += c.length;
          // 响应体超限：立刻断开并报错，防止把进程内存打爆（审计 H-3）
          if (received > maxBytes) {
            res.destroy(
              Object.assign(new Error(`upstream body exceeds ${maxBytes} bytes`), { code: 'EUPSTREAM_TOO_LARGE' }),
            );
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
          const sock = state.socketRef ?? req.socket ?? null;
          const tlsVersion = isHttps ? ((sock as TLSSocket | null)?.getProtocol?.() ?? null) : null;

          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            remoteIp: normalizeIp(sock?.remoteAddress ?? null),
            remotePort: sock?.remotePort ?? null,
            httpVersion: res.httpVersion,
            tlsVersion,
            reused: state.reused,
            timing: computeTiming(state, isHttps, ended),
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

    bindSocketTiming(req, state, isHttps);
    req.on('error', (e) => fail(e));

    // 客户端断开：中断上游，别再白跑一趟（审计 K4）
    if (opts.signal) {
      if (opts.signal.aborted) req.destroy(clientAbortError());
      else opts.signal.addEventListener('abort', () => req.destroy(clientAbortError()), { once: true });
    }

    if (opts.body && opts.body.length) req.write(opts.body);
    req.end();
  });
}

/**
 * 流式上游请求：**不读取响应体**，把 IncomingMessage 直接交出去。
 *
 * 适用：SSE、大文件下载、octet-stream、视频分片、未知长度分块响应。
 * 调用方 pipe 结束后从 `timing` 拿分阶段耗时（该 Promise 永不 reject）。
 *
 * 与缓冲版共享全部连接/打点逻辑，差别只在 body 不被收集。
 */
export async function requestUpstreamStream(url: URL, opts: UpstreamRequestOptions): Promise<UpstreamStreamResponse> {
  const isHttps = url.protocol === 'https:';
  const doRequest = isHttps ? httpsRequest : httpRequest;

  return new Promise<UpstreamStreamResponse>((resolve, reject) => {
    const state: ConnectionState = {
      t0: performance.now(),
      dnsEnd: 0,
      tcpEnd: 0,
      tlsEnd: 0,
      firstByteAt: 0,
      reused: false,
      socketRef: null,
    };
    /** 连接阶段超时（等响应头）；拿到响应头后换成空闲超时 */
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let resolveTiming: (t: UpstreamTiming) => void = () => undefined;
    const timing = new Promise<UpstreamTiming>((r) => {
      resolveTiming = r;
    });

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
      // 即使失败也要结算 timing，避免调用方 await 悬挂
      resolveTiming(computeTiming(state, isHttps, performance.now()));
      reject(e);
    };

    let req: ClientRequest;
    try {
      req = doRequest(buildOptions(url, opts), (res) => {
        state.firstByteAt = performance.now();
        clearTimer();

        const sock = state.socketRef ?? req.socket ?? null;
        const tlsVersion = isHttps ? ((sock as TLSSocket | null)?.getProtocol?.() ?? null) : null;

        const sockForIdle = (state.socketRef ?? req.socket) as Socket | null;
        let onIdleTimeout: (() => void) | null = null;
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimer();
          // 归还连接前撤掉空闲超时，否则复用的 keep-alive socket 会带着它进下一个请求
          if (sockForIdle && onIdleTimeout) {
            sockForIdle.off('timeout', onIdleTimeout);
            try {
              sockForIdle.setTimeout(0);
            } catch {
              /* 已关闭 */
            }
            onIdleTimeout = null;
          }
          resolveTiming(computeTiming(state, isHttps, performance.now()));
        };
        res.once('end', finish);
        res.once('close', finish);
        res.once('error', finish);

        // 空闲超时：长时间没有任何新数据才断（大文件慢速下载不该被总时长卡死）。
        //
        // 必须用 socket 级超时，**不能** `res.on('data', arm)` 计时：
        // 给流挂 data 监听器会把它切到 flowing 模式并同步吐出已缓冲的首块，
        // 那块数据只进了计时回调、没进调用方的管道 —— 表现为「SSE 首帧延迟到第二帧」
        // 「大文件正好少一个 chunk」。
        const idleMs = opts.idleTimeoutMs ?? 0;
        if (idleMs > 0 && sockForIdle && typeof sockForIdle.setTimeout === 'function') {
          onIdleTimeout = (): void => {
            res.destroy(
              Object.assign(new Error('upstream idle timeout'), {
                code: 'ETIMEDOUT',
              }),
            );
          };
          sockForIdle.setTimeout(idleMs);
          sockForIdle.once('timeout', onIdleTimeout);
        }

        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          stream: res,
          remoteIp: normalizeIp(sock?.remoteAddress ?? null),
          remotePort: sock?.remotePort ?? null,
          httpVersion: res.httpVersion,
          tlsVersion,
          reused: state.reused,
          timing,
        });
      });
    } catch (e) {
      fail(e);
      return;
    }

    timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
    }, opts.timeoutMs);

    bindSocketTiming(req, state, isHttps);
    req.on('error', (e) => fail(e));

    if (opts.signal) {
      if (opts.signal.aborted) req.destroy(clientAbortError());
      else opts.signal.addEventListener('abort', () => req.destroy(clientAbortError()), { once: true });
    }

    if (opts.body && opts.body.length) req.write(opts.body);
    req.end();
  });
}

/** 关闭全部空闲连接（进程退出 / 单测收尾用） */
export function destroyAgents(): void {
  httpAgent.destroy();
  httpsAgent.destroy();
}
