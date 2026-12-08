import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface RequestOptions {
  base: string;
  path: string;
  method?: 'GET' | 'POST';
  form?: Record<string, string>;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  token?: string;
  tokenIn?: 'query' | 'header' | 'none';
  tokenField?: string;
  timeoutMs?: number;
}

export interface HttpResult {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  durationMs: number;
}

const LOG_DIR = process.env.CLI_LOG_DIR ?? path.resolve(process.cwd(), 'logs');
const RETRY_DELAYS = [1000, 2000, 4000];
const MASK_HEADERS = new Set(['authorization', 'token', 'cookie', 'set-cookie']);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function today(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

async function logLine(entry: Record<string, unknown>): Promise<void> {
  try {
    await mkdir(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `cli-${today()}.jsonl`);
    await appendFile(file, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // 日志失败不影响主流程
  }
}

function maskHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    out[k] = MASK_HEADERS.has(k.toLowerCase()) ? '***' : v;
  }
  return out;
}

function buildUrl(o: RequestOptions): URL {
  const base = o.base.endsWith('/') ? o.base : o.base + '/';
  const rel = o.path.replace(/^\/+/, '');
  const url = new URL(rel, base);
  if (o.query) for (const [k, v] of Object.entries(o.query)) url.searchParams.set(k, v);
  if (o.token && (o.tokenIn ?? 'query') === 'query') {
    url.searchParams.set(o.tokenField ?? 'token', o.token);
  }
  return url;
}

/**
 * 表单请求：application/x-www-form-urlencoded。
 * 网络错误按 1s / 2s / 4s 指数退避重试 3 次（总计最多 4 次请求）。
 */
export async function formRequest(o: RequestOptions): Promise<HttpResult> {
  const url = buildUrl(o);
  const method = o.method ?? 'POST';
  const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
  if (o.token && (o.tokenIn ?? 'query') === 'header') {
    headers[o.tokenField ?? 'token'] = o.token;
  }

  let body: string | undefined;
  if (method !== 'GET' && o.form) {
    body = new URLSearchParams(o.form).toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 20_000);
    try {
      const res = await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      const text = await res.text();
      const durationMs = Date.now() - started;
      const respHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => (respHeaders[k] = v));
      clearTimeout(timer);

      await logLine({
        ts: new Date().toISOString(),
        method,
        url: url.toString(),
        headers: maskHeaders(headers),
        form: o.form ?? null,
        status: res.status,
        durationMs,
        body: text.slice(0, 8000),
      });

      return { status: res.status, ok: res.ok, headers: respHeaders, text, durationMs };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      await logLine({ ts: new Date().toISOString(), method, url: url.toString(), error: String(err), attempt });
      if (attempt < RETRY_DELAYS.length) {
        process.stderr.write(
          `[net] 第 ${attempt + 1} 次请求失败（${String(err)}），${RETRY_DELAYS[attempt] / 1000}s 后重试\n`,
        );
        await sleep(RETRY_DELAYS[attempt]);
      }
    }
  }

  throw new Error(`网络请求连续失败: ${String(lastError)}`);
}
