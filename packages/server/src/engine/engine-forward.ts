import type { Request, Response } from 'express';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ClientRequest } from 'node:http';
import { pickClientIp } from '../common/client-ip';

/** 转发超时（预览引擎不接慢请求，超时即降级回稳定内核） */
const FORWARD_TIMEOUT_MS = 20_000;

/** 不转发的 hop-by-hop 请求头 */
const SKIP_REQ_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface ForwardResult {
  /** 是否已由 engine 完整处理并回写响应（false=调用方应降级走内核） */
  handled: boolean;
  /** engine 返回的原始状态码（handled=true 时有效） */
  status?: number;
  error?: string;
  /** v2.0.0-a5：engine 已回写的响应头/体（供调用方补落库；engine 路径此前完全不入库） */
  respHeaders?: Record<string, string>;
  respBody?: Buffer;
}

/**
 * 把一个已读入 body 的 express 请求转发到 engine 数据面（本地 HTTP），
 * 并把 engine 的响应（状态/头/体）原样回写给客户端。
 *
 * 这是「流量切到引擎」的关键一跳：
 *   客户端 → NestJS 入口 → engine 数据面(127.0.0.1:18080) → 真实上游
 * engine 负责规则动作（pass/mock/deny/drop）与转发；NestJS 只做搬运。
 *
 * 任何失败（连接拒绝/超时/非 2xx 层错误）都返回 handled=false，让调用方
 * 回退到原有 NestJS 代理逻辑——保证预览引擎不稳时不影响可用流量。
 */
export async function forwardToEngine(
  req: Request,
  res: Response,
  targetBase: string,
  reqBodyBuf: Buffer,
): Promise<ForwardResult> {
  return new Promise<ForwardResult>((resolve) => {
    let settled = false;
    const done = (result: ForwardResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const url = new URL(targetBase);
    const target = new URL(req.url ?? '/', url);
    target.protocol = url.protocol;
    target.host = url.host;
    target.port = url.port;

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (SKIP_REQ_HEADERS.has(key) || key === 'host' || v === undefined) continue;
      headers[k] = Array.isArray(v) ? v : String(v);
    }
    // engine 需要真实 host 做 host 维度统计与规则匹配
    if (req.headers.host) headers['host'] = req.headers.host;

    // v2.0.0-a7：WAF 需要可信客户端 IP。用入口侧 trusted-proxy 口径解析后，
    // 通过内部头注入并**覆盖客户端同名头**——数据面只认这个头，杜绝 XFF 伪造绕过封禁。
    const trustedClientIp = pickClientIp(req);
    headers['x-rpplus-client-ip'] = trustedClientIp ?? '';

    const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream: ClientRequest = doRequest(
      target,
      {
        method: req.method ?? 'GET',
        headers,
        timeout: FORWARD_TIMEOUT_MS,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        // v2.0.0-a5：engine 明确标记自身处理失败（上游 TLS/连接错误→502 空 body）时，
        // 绝不把空响应当成功回写——降级回 NestJS 稳定内核重发，避免「切 engine 后全空」。
        if (upRes.headers['x-engine-error'] !== undefined) {
          // 必须消费完响应体再降级，否则连接半开、后续复用出问题
          upRes.resume();
          done({ handled: false, status, error: `engine 处理失败(${status})，降级内核` });
          return;
        }
        // 收集响应体（预览版数据量可控；挂了就降级）
        const chunks: Buffer[] = [];
        upRes.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
        upRes.on('end', () => {
          if (res.headersSent || res.writableEnded) {
            done({ handled: false, status, error: '响应已发出，放弃 engine 回写' });
            return;
          }
          res.statusCode = status;
          const respHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (v === undefined) continue;
            const key = k.toLowerCase();
            if (key === 'content-length' || key === 'transfer-encoding' || key === 'connection') continue;
            const val = Array.isArray(v) ? v.join(', ') : v;
            res.setHeader(k, val);
            respHeaders[k] = val;
          }
          res.setHeader('x-data-plane', 'engine');
          const respBody = Buffer.concat(chunks);
          res.end(respBody);
          done({ handled: true, status, respHeaders, respBody });
        });
        upRes.on('error', (err) => done({ handled: false, status, error: err.message }));
      },
    );

    upstream.on('timeout', () => {
      upstream.destroy(new Error('engine 转发超时'));
    });
    upstream.on('error', (err) => {
      done({ handled: false, error: `engine 转发失败: ${err.message}` });
    });

    if (reqBodyBuf.length > 0) upstream.write(reqBodyBuf);
    upstream.end();
  });
}
