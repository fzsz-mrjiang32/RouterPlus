import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createContext, Script } from 'node:vm';
import type { Worker } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * RP++ Workers —— 自托管的轻量脚本运行时（类 Cloudflare Workers 心智模型）。
 *
 * 安全边界与 rewrite script-sandbox 一致：面向管理员自写脚本，vm 只防手滑不防恶意。
 * - 不注入 require / process / Buffer；codeGeneration 关闭（eval / new Function 不可用）；
 * - 硬超时中断同步死循环；只读 env/KV 快照；
 * - 脚本通过 `return` 或一个 `Response(...)` 返回值，输出统一序列化为文本。
 */
const SCRIPT_TIMEOUT_MS = 200;
const MAX_CODE_BYTES = 128 * 1024;
const MAX_KV_KEYS = 200;

export interface WorkerRunOutput {
  ok: boolean;
  result: string;
  logs: string[];
  error?: string;
  durationMs: number;
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);
  /** 进程内 KV：worker 名 -> (key -> value)，重启即失效（与 CF Workers KV 的持久语义不同，如实说明） */
  private kv = new Map<string, Map<string, string>>();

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
    note?: string | null;
  }): Promise<Worker> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('Worker 名称不能为空');
    if (!/^[a-zA-Z0-9_\- ]{1,80}$/.test(name)) throw new BadRequestException('Worker 名称含非法字符');
    const script = String(input.script ?? '');
    if (Buffer.byteLength(script, 'utf8') > MAX_CODE_BYTES) {
      throw new BadRequestException(`脚本超过 ${MAX_CODE_BYTES / 1024}KB 上限`);
    }
    const err = this.validate(script);
    if (err) throw new BadRequestException(err);
    const data = {
      name,
      script,
      route: String(input.route ?? '').trim(),
      enabled: input.enabled !== false,
      note: input.note ?? null,
    };
    if (input.id) return this.prisma.worker.update({ where: { id: input.id }, data });
    return this.prisma.worker.create({ data });
  }

  async remove(id: string): Promise<void> {
    await this.prisma.worker.delete({ where: { id } }).catch(() => undefined);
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
   * 在沙箱中运行脚本。
   * 注入的全局：request（输入）、env（只读配置）、KV（get/put/delete）、console（收集日志）、Response（构造函数）。
   */
  run(worker: { name: string; script: string }, input: unknown, env: Record<string, string> = {}): WorkerRunOutput {
    const started = Date.now();
    const logs: string[] = [];
    if (!worker.script || !worker.script.trim()) {
      return { ok: true, result: '', logs, durationMs: Date.now() - started };
    }

    let kvStore = this.kv.get(worker.name);
    if (!kvStore) {
      kvStore = new Map<string, string>();
      this.kv.set(worker.name, kvStore);
    }
    const kvApi = {
      get: (key: string): string | null => kvStore!.get(String(key)) ?? null,
      put: (key: string, value: string): void => {
        if (kvStore!.size < MAX_KV_KEYS) kvStore!.set(String(key), String(value));
      },
      delete: (key: string): void => {
        kvStore!.delete(String(key));
      },
    };

    const safeConsole = {
      log: (...args: unknown[]): void => {
        logs.push(args.map(stringify).join(' '));
      },
      info: (...args: unknown[]): void => {
        logs.push(args.map(stringify).join(' '));
      },
      warn: (...args: unknown[]): void => {
        logs.push(`WARN ${args.map(stringify).join(' ')}`);
      },
      error: (...args: unknown[]): void => {
        logs.push(`ERROR ${args.map(stringify).join(' ')}`);
      },
    };

    // Response 轻量构造函数：CF Workers 心智模型，但这里只做数据载体
    class MiniResponse {
      constructor(
        public body: unknown = null,
        public init: Record<string, unknown> = {},
      ) {}
      toJSON(): Record<string, unknown> {
        return { body: this.body, ...this.init };
      }
    }

    const sandbox: Record<string, unknown> = {
      request: input,
      env: Object.freeze({ ...env }),
      KV: kvApi,
      console: safeConsole,
      Response: MiniResponse,
      JSON,
      Math,
      Date,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      parseInt,
      parseFloat,
      isNaN,
      encodeURIComponent,
      decodeURIComponent,
    };

    try {
      const context = createContext(sandbox, {
        codeGeneration: { strings: false, wasm: false },
        name: `worker:${worker.name}`,
      });
      // 用 IIFE 包裹以支持顶层 return（CF Workers 风格：addEventListener 或默认导出，
      // 这里简化为「最后一行表达式或显式 return」）
      const wrapped = `(function(){ ${worker.script}\n})()`;
      const script = new Script(wrapped, { filename: 'worker.js' });
      const value = script.runInContext(context, { timeout: SCRIPT_TIMEOUT_MS });
      return { ok: true, result: stringify(value), logs, durationMs: Date.now() - started };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`Worker ${worker.name} 运行失败: ${msg}`);
      return { ok: false, result: '', logs, error: msg, durationMs: Date.now() - started };
    }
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

function stringify(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** 简单 glob：* 匹配任意段，? 匹配单字符 */
function globMatch(pattern: string, path: string): boolean {
  const norm = (s: string) => `/${String(s ?? '').replace(/^\/+/, '')}`;
  const p = norm(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${p}$`).test(norm(path));
  } catch {
    return false;
  }
}
