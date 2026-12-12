import { BadRequestException, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Script } from 'node:vm';
import type { Worker } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { runInSandbox, type KVAdapter, type SandboxInput, type SandboxOutput } from './worker-sandbox';
import { createSafeFetch } from './worker-net';
import { WorkerThreadPool } from './worker-pool';
import { hostListMatches, isValidHostPattern, normalizeRoutePath, parseBindingRoute, splitHostPatterns } from '../common/route';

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
export class WorkerService implements OnModuleDestroy {
  private readonly logger = new Logger(WorkerService.name);

  /** 数据面热路径缓存：Worker 表是低频写、每请求都要按 route 匹配，绝不能每请求查库。
   *  TTL 与规则/封禁缓存同档；单飞避免 TTL 到期瞬间 32 个请求同时打库。 */
  private routeCache: Worker[] | null = null;
  private routeCachedAt = 0;
  private routeLoading: Promise<Worker[]> | null = null;
  private static readonly ROUTE_TTL_MS = 1_500;

  /** 脚本执行线程池（懒加载；构建产物缺失时保持 null 走进程内回退） */
  private pool: WorkerThreadPool | null | undefined;
  /** 线程池被判定不可用后不再反复重建，直接走进程内 */
  private poolDisabled = false;

  /**
   * KV 快照短缓存（v2.0.0-a2）：Worker 路由是热路径，每请求读一次 WorkerKv 表在
   * 高并发下会成为新的 DB 热点。KV 写入低频，读侧缓存 1s；任何写入后立即失效。
   * 另外脚本完全没引用 `KV` 时直接跳过查询（大多数 Worker 并不用 KV）。
   */
  private readonly kvCache = new Map<string, { at: number; entries: Array<[string, string]> }>();
  private static readonly KV_TTL_MS = 1_000;

  constructor(private readonly prisma: PrismaService) {}

  onModuleDestroy(): void {
    this.pool?.destroy();
    this.pool = null;
  }

  /** 懒创建线程池：没有 worker 流量时不占线程 */
  private ensurePool(): WorkerThreadPool | null {
    if (this.poolDisabled) return null;
    if (this.pool !== undefined) {
      if (this.pool && !this.pool.available) {
        this.poolDisabled = true;
        this.pool = null;
      }
      return this.pool;
    }
    this.pool = WorkerThreadPool.create();
    if (this.pool) this.logger.log(`Worker 线程池已启用（size=${this.pool.workerCount}）`);
    else this.logger.debug('Worker 线程池不可用，回退进程内执行（脚本会占用主事件循环）');
    return this.pool;
  }

  /** Worker 变更后立即失效，保证管理面板改完下次请求即生效 */
  private invalidateRoutes(): void {
    this.routeCache = null;
    this.routeCachedAt = 0;
  }

  private async routableWorkers(): Promise<Worker[]> {
    const now = Date.now();
    if (this.routeCache && now - this.routeCachedAt < WorkerService.ROUTE_TTL_MS) return this.routeCache;
    if (!this.routeLoading) {
      this.routeLoading = this.prisma.worker
        .findMany({ where: { enabled: true } })
        .then((rows) => {
          const routed = rows.filter((w) => !!w.route);
          this.routeCache = routed;
          this.routeCachedAt = Date.now();
          return routed;
        })
        .catch(() => this.routeCache ?? [])
        .finally(() => {
          this.routeLoading = null;
        });
    }
    return this.routeLoading;
  }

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
    /** 绑定主机（逗号分隔，支持 *.example.com）；空=不限主机 */
    hosts?: string;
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

    // v2.0.0-a2：路由输入兼容 Cloudflare 风格 `example.com/api/*`。
    // 显式 hosts 优先；未填时从 route 文本里解析出的主机回填。
    const parsed = parseBindingRoute(input.route);
    const route = parsed.path ? normalizeRoutePath(parsed.path) : '';
    const hosts = this.normalizeHosts(input.hosts ?? '') || parsed.hosts.join(',');

    const data = {
      name,
      script,
      route,
      hosts,
      enabled: input.enabled !== false,
      timeoutMs,
      note: input.note ?? null,
    };
    const saved = input.id
      ? await this.prisma.worker.update({ where: { id: input.id }, data })
      : await this.prisma.worker.create({ data });
    this.invalidateRoutes();
    return saved;
  }

  /** 校验并归一化 hosts（逗号分隔）；非法项直接报错，避免「保存成功但永不命中」 */
  private normalizeHosts(raw: string): string {
    const list = splitHostPatterns(raw);
    if (list.length > 32) throw new BadRequestException('hosts 最多 32 项');
    for (const h of list) {
      if (!isValidHostPattern(h)) throw new BadRequestException(`hosts 含非法主机名: ${h}`);
    }
    return list.join(',');
  }

  async remove(id: string): Promise<void> {
    const row = await this.prisma.worker.findUnique({ where: { id } });
    await this.prisma.worker.delete({ where: { id } }).catch(() => undefined);
    if (row) {
      this.kvCache.delete(row.name);
      await this.prisma.workerKv.deleteMany({ where: { workerName: row.name } }).catch(() => undefined);
    }
    this.invalidateRoutes();
  }

  async setEnabled(id: string, enabled: boolean): Promise<Worker> {
    const row = await this.prisma.worker.update({ where: { id }, data: { enabled } });
    this.invalidateRoutes();
    return row;
  }

  /** 保存时试编译，返回 null 表示语法合法 */
  validate(script: string): string | null {
    if (!script || !script.trim()) return null;
    try {
      // 与 runInSandbox 的包装保持一致：脚本允许顶层 return / await（会包进 async IIFE）。
      // 旧实现直接 new Script(script) 会把合法的顶层 return 判成语法错误。
      new Script(`(async function(){\n${script}\n})()`, { filename: 'worker.js' });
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
   *
   * v2.0.0-a2：优先丢进 `worker_threads` 池执行，脚本里的重计算/同步循环不再阻塞
   * 主事件循环；线程池不可用时回退进程内 vm（行为一致，只是会占用主线程）。
   * 这是异步方法：调用方需 await（proxy 与 GraphQL resolver 均已改为 await）。
   */
  async run(
    worker: { name: string; script: string; timeoutMs?: number },
    input: unknown,
    env: Record<string, string> = {},
    options: { hooks?: Array<'request' | 'response'> } = {},
  ): Promise<WorkerRunOutput> {
    const request = normalizeRequestInput(input);
    const hooks = options.hooks ?? [];
    const timeoutMs = worker.timeoutMs || DEFAULT_TIMEOUT_MS;

    // KV 快照：脚本没引用 KV 就不查库；引用了则走 1s 缓存，写后失效。
    const usesKv = /\bKV\b/.test(worker.script);
    const kvEntries = usesKv ? await this.kvSnapshot(worker.name) : [];

    const pool = this.ensurePool();
    if (pool) {
      const out = await pool.run({
        script: worker.script,
        request,
        hooks,
        env,
        kvEntries,
        timeoutMs,
        name: worker.name,
      });
      await this.applyKvMutations(worker.name, kvEntries, out.kvWrites, out.kvDeletes);
      if (Object.keys(out.kvWrites).length || out.kvDeletes.length) this.kvCache.delete(worker.name);
      return {
        ok: out.ok,
        result: out.result,
        logs: out.logs,
        ...(out.error ? { error: out.error } : {}),
        durationMs: out.durationMs,
        flow: out.flow,
      };
    }

    // ---- 回退：进程内 vm（无构建产物 / 线程池创建失败）----
    const sandboxInput: SandboxInput = {
      script: worker.script,
      request,
      hooks,
      env,
      kv: this.kvAdapter(worker.name, kvEntries),
      fetchImpl: createSafeFetch(),
      timeoutMs,
      name: worker.name,
    };
    const out = await runInSandbox(sandboxInput);
    // 回退路径的 KV 写入是 fire-and-forget，直接失效缓存，下一次重新读库
    if (usesKv) this.kvCache.delete(worker.name);
    return {
      ok: out.ok,
      result: out.result,
      logs: out.logs,
      ...(out.error ? { error: out.error } : {}),
      durationMs: out.durationMs,
      flow: out.flow,
    };
  }

  /** 读 KV 快照（1s TTL，写后失效）；失败时返回空快照，不阻塞脚本执行 */
  private async kvSnapshot(workerName: string): Promise<Array<[string, string]>> {
    const now = Date.now();
    const cached = this.kvCache.get(workerName);
    if (cached && now - cached.at < WorkerService.KV_TTL_MS) return cached.entries;
    const rows = await this.prisma.workerKv.findMany({ where: { workerName } }).catch(() => []);
    const entries = rows.map((r) => [r.key, r.value] as [string, string]);
    this.kvCache.set(workerName, { at: now, entries });
    return entries;
  }

  /** 回退路径的 KV 适配器：读一次全量到内存，写操作即时落库 */
  private kvAdapter(workerName: string, entries: Array<[string, string]>): KVAdapter {
    const snap = new Map<string, string>(entries);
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

  /**
   * 线程池执行后的 KV 落库：把 worker 线程里记录的写入/删除应用到 DB。
   * 上限 MAX_KV_KEYS 在这里统一收口（线程内不知道 DB 里已有多少键）。
   */
  private async applyKvMutations(
    workerName: string,
    snapshot: Array<[string, string]>,
    writes: Record<string, string>,
    deletes: string[],
  ): Promise<void> {
    const existing = new Set(snapshot.map(([k]) => k));
    let count = existing.size;
    const ops: Array<Promise<unknown>> = [];
    for (const [key, value] of Object.entries(writes)) {
      if (!existing.has(key)) {
        if (count >= MAX_KV_KEYS) continue;
        count += 1;
      }
      ops.push(
        this.prisma.workerKv
          .upsert({
            where: { workerName_key: { workerName, key } },
            create: { workerName, key, value },
            update: { value },
          })
          .catch(() => undefined),
      );
    }
    for (const key of deletes) {
      if (existing.has(key)) count -= 1;
      ops.push(this.prisma.workerKv.deleteMany({ where: { workerName, key } }).catch(() => undefined));
    }
    if (ops.length) await Promise.all(ops);
  }

  /**
   * 供 proxy 调用：找到最具体的命中 Worker。
   *
   * 兼容旧签名 `matchRoute(path)`：只传一个参数时按「不限主机」处理。
   * 绑定主机为空 = 不限主机（旧数据）；hosts 命中 + 路径 glob 命中后，
   * 取 route 最长（更具体）的一条，避免 `/api/*` 抢走 `/api/admin/*`。
   */
  async matchRoute(hostOrPath: string, maybePath?: string): Promise<Worker | null> {
    const requestPath = maybePath === undefined ? hostOrPath : maybePath;
    const requestHost = maybePath === undefined ? '' : hostOrPath;
    const workers = await this.routableWorkers();
    let best: Worker | null = null;
    let bestLen = -1;
    for (const worker of workers) {
      if (!hostListMatches(splitHostPatterns(worker.hosts), requestHost)) continue;
      if (!globMatch(worker.route, requestPath)) continue;
      const len = normalizeRoutePath(worker.route).length;
      if (len > bestLen) {
        best = worker;
        bestLen = len;
      }
    }
    return best;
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
