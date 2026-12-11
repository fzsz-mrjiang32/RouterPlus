import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Script } from 'node:vm';
import type { Worker } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  makeHeaders,
  runInSandbox,
  type FetchLike,
  type KVAdapter,
  type SandboxInput,
  type SandboxOutput,
} from './worker-sandbox';

/**
 * RP++ Workers —— 对齐 mitmproxy addon 心智模型的轻量脚本运行时。
 *
 * 脚本 API：注入 flow（request/response/kill），支持 addEventListener('request'|'response', fn)
 * 及顶层 request(flow)/response(flow) 具名钩子；兼容旧的顶层 return / __respond 短路。
 *
 * 已修复的旧限制：
 *  - KV 持久化到 WorkerKv 表（进程重启不丢；上限 200 键）；
 *  - 支持 async 钩子 / Promise（受可配总超时约束）；
 *  - 标准 Response（status/headers/text()/json()）；
 *  - 受控 fetch（仅 http(s)、超时、禁止私网/回环，防 SSRF）。
 *
 * 安全边界：面向管理员自写脚本，vm 只防手滑不防恶意。不要运行来源不可信的脚本。
 */
const MAX_KV_KEYS = 200;
const DEFAULT_TIMEOUT_MS = 2000;
const FETCH_TIMEOUT_MS = 3000;
const MAX_FETCH_BYTES = 512 * 1024;

export interface WorkerRunOutput {
  ok: boolean;
  result: string;
  logs: string[];
  error?: string;
  durationMs: number;
  /** mitmproxy 风格 flow 快照 */
  flow?: SandboxOutput['flow'];
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll(): Promise<Worker[]> {
    return this.prisma.worker.findMany({ orderBy: { name: 'asc' } });
  }

  async findById(id: string): Promise<Worker | null> {
    return this.prisma.worker.findUnique({ where: { id } });
  }

  async upsert(input: {
    id?: string;
    name: string;
    script: string;
    route?: string;
    enabled?: boolean;
    timeoutMs?: number;
    note?: string | null;
  }): Promise<Worker> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('Worker 名称不能为空');
    if (!/^[a-zA-Z0-9_\- ]{1,80}$/.test(name)) throw new BadRequestException('Worker 名称含非法字符');
    const script = String(input.script ?? '');
    const err = this.validate(script);
    if (err) throw new BadRequestException(err);
    const timeoutMs = Math.max(0, Math.min(30000, Math.trunc(Number(input.timeoutMs) || 0)));
    const data = {
      name,
      script,
      route: String(input.route ?? '').trim(),
      enabled: input.enabled !== false,
      timeoutMs,
      note: input.note ?? null,
    };
    if (input.id) return this.prisma.worker.update({ where: { id: input.id }, data });
    return this.prisma.worker.create({ data });
  }

  async remove(id: string): Promise<void> {
    const row = await this.prisma.worker.findUnique({ where: { id } });
    await this.prisma.worker.delete({ where: { id } }).catch(() => undefined);
    if (row) await this.prisma.workerKv.deleteMany({ where: { workerName: row.name } }).catch(() => undefined);
  }

  async setEnabled(id: string, enabled: boolean): Promise<Worker> {
    return this.prisma.worker.update({ where: { id }, data: { enabled } });
  }

  /** 保存时试编译，返回 null 表示语法合法 */
  validate(script: string): string | null {
    if (!script || !script.trim()) return null;
    try {
      new Script(script, { filename: 'worker.js' });
      return null;
    } catch (e) {
      return `脚本语法错误: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** 记录一次执行（供列表统计） */
  async recordRun(id: string): Promise<void> {
    await this.prisma.worker
      .update({ where: { id }, data: { execCount: { increment: 1 }, lastRunAt: new Date() } })
      .catch(() => undefined);
  }

  /**
   * 运行脚本（mitmproxy 风格 flow + 持久化 KV + 受控 fetch）。
   * 这是异步方法：调用方需 await（proxy 与 GraphQL resolver 均已改为 await）。
   */
  async run(
    worker: { name: string; script: string; timeoutMs?: number },
    input: unknown,
    env: Record<string, string> = {},
    options: { hooks?: Array<'request' | 'response'> } = {},
  ): Promise<WorkerRunOutput> {
    const kv = await this.persistentKv(worker.name);
    const sandboxInput: SandboxInput = {
      script: worker.script,
      request: normalizeRequestInput(input),
      hooks: options.hooks ?? [],
      env,
      kv,
      fetchImpl: this.safeFetch(),
      timeoutMs: worker.timeoutMs || DEFAULT_TIMEOUT_MS,
      name: worker.name,
    };
    const out = await runInSandbox(sandboxInput);
    return {
      ok: out.ok,
      result: out.result,
      logs: out.logs,
      ...(out.error ? { error: out.error } : {}),
      durationMs: out.durationMs,
      flow: out.flow,
    };
  }

  /** 持久化 KV 适配器：读一次全量到内存，写操作即时落库 */
  private async persistentKv(workerName: string): Promise<KVAdapter> {
    const rows = await this.prisma.workerKv.findMany({ where: { workerName } }).catch(() => []);
    const present = rows.map((r) => r.key);
    const snap = new Map<string, string>(rows.map((r) => [r.key, r.value]));
    return {
      get: (key: string) => snap.get(key) ?? null,
      put: (key: string, value: string) => {
        if (!snap.has(key) && snap.size >= MAX_KV_KEYS) return; // 超限静默丢弃（与旧行为一致）
        snap.set(key, value);
        void this.prisma.workerKv
          .upsert({
            where: { workerName_key: { workerName, key } },
            create: { workerName, key, value },
            update: { value },
          })
          .catch(() => undefined);
      },
      delete: (key: string) => {
        snap.delete(key);
        void this.prisma.workerKv.deleteMany({ where: { workerName, key } }).catch(() => undefined);
      },
    };
  }

  /** 受控 fetch：仅 http(s)、禁私网/回环、超时与字节上限，防 SSRF */
  private safeFetch(): FetchLike {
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
      const host = target.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host.endsWith('.local') ||
        host.endsWith('.internal')
      ) {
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
        return {
          ok: res.ok,
          status: res.status,
          headers: makeHeaders(Object.fromEntries(res.headers.entries())),
          text: async () => text,
          json: async () => JSON.parse(text) as unknown,
        };
      } finally {
        clearTimeout(timer);
      }
    };
  }

  /** 供 proxy 调用：找到第一条命中的启用 worker */
  async matchRoute(path: string): Promise<Worker | null> {
    const workers = (await this.prisma.worker.findMany({ where: { enabled: true } })).filter((w) => !!w.route);
    for (const worker of workers) {
      if (globMatch(worker.route, path)) return worker;
    }
    return null;
  }
}

/** 归一化为 flow.request 结构 */
function normalizeRequestInput(input: unknown): SandboxInput['request'] {
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (!obj) return { method: 'GET', path: '/', headers: {}, content: '' };
  const headersRaw = obj.headers && typeof obj.headers === 'object' ? (obj.headers as Record<string, unknown>) : {};
  const headers: Record<string, string | number | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headersRaw)) {
    if (v === undefined || v === null) continue;
    headers[k] = typeof v === 'string' || typeof v === 'number' || Array.isArray(v) ? (v as string | number | string[]) : String(v);
  }
  return {
    method: String(obj.method ?? 'GET').toUpperCase(),
    url: String(obj.url ?? obj.path ?? '/'),
    path: String(obj.path ?? '/'),
    headers,
    content: typeof obj.content === 'string' ? obj.content : obj.text != null ? String(obj.text) : '',
  };
}

/** 简单 glob：* 匹配任意段，? 匹配单字符 */
export function globMatch(pattern: string, path: string): boolean {
  const norm = (s: string) => `/${String(s ?? '').replace(/^\/+/, '')}`;
  const p = norm(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${p}$`).test(norm(path));
  } catch {
    return false;
  }
}
