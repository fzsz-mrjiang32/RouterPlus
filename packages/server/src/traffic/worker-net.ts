/**
 * Worker 脚本可用的受控 fetch（进程内回退与 worker 线程共用）。
 *
 * 与旧实现的唯一区别是把「安全判定」抽出来，便于两条执行路径复用同一份语义：
 * 仅 http(s)、禁止私网/回环/内网域名、3s 超时、响应体上限 512KB。
 *
 * 注意：worker 线程有独立事件循环，这里的 fetch 在 worker 内执行不会阻塞主线程；
 * 进程内回退路径下它会占用主事件循环，因此**优先走线程池**。
 */
import { makeHeaders, type FetchLike, type FlowHeaders } from './worker-sandbox';

export const FETCH_TIMEOUT_MS = 3_000;
export const MAX_FETCH_BYTES = 512 * 1024;

/** 私网 / 回环 / 内网域名判定（SSRF 第一道闸） */
export function isBlockedFetchHost(hostRaw: string): boolean {
  const host = hostRaw.toLowerCase();
  return (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
}

/** 构造一个受控 fetch 实现（每次调用独立超时） */
export function createSafeFetch(): FetchLike {
  return async (url: string, init: unknown = {}) => {
    let target: URL;
    try {
      target = new URL(String(url));
    } catch {
      throw new Error('fetch: 非法 URL');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error('fetch: 仅允许 http(s)');
    }
    if (isBlockedFetchHost(target.hostname)) {
      throw new Error('fetch: 禁止访问私网/回环地址');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const opts = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: string };
      const res = await fetch(target.toString(), {
        method: opts.method ?? 'GET',
        headers: opts.headers,
        body: opts.body,
        signal: controller.signal,
      });
      const text = (await res.text()).slice(0, MAX_FETCH_BYTES);
      const headers: FlowHeaders = makeHeaders(Object.fromEntries(res.headers.entries()));
      return {
        ok: res.ok,
        status: res.status,
        headers,
        text: async () => text,
        json: async () => JSON.parse(text) as unknown,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
