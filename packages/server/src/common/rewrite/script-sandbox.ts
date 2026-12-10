/**
 * JS 改写脚本沙箱（运维自写脚本，不是不可信输入）。
 *
 * 定位：vm 只防「手滑」，不防「恶意」——同一防线的还有：
 *   - 不注入 require / process / Buffer / fetch / globalThis 宿主引用；
 *   - codeGeneration 关闭，脚本内 eval / new Function 不可用；
 *   - 50ms 硬超时，同步死循环可被中断；
 *   - 只读 ctx 快照是深拷贝后冻结的对象，脚本改不动宿主状态；
 *   - 写操作只能走白名单回调（setHeader/removeHeader/setBody/setVar），
 *     且回调内部仍然过保护头名单与非法变量名检查。
 *
 * 结论：这是给管理员写改写逻辑用的「受限脚本」，不是运行用户输入的沙箱。
 * 文档里如实写明这条边界，避免被误当成安全隔离机制。
 */
import { createContext, Script } from 'node:vm';
import { isProtectedHeader } from './header-rewrite';
import type { RewriteContext, RewriteWorkspace } from './types';

const SCRIPT_TIMEOUT_MS = 50;
const MAX_CODE_BYTES = 32 * 1024;
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SNAPSHOT_DEPTH = 8;

/** 脚本语法/体积校验失败时抛出；保存规则时用它做即时校验 */
export class RewriteScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RewriteScriptError';
  }
}

/** 脚本编译缓存上限：规则脚本在请求之间是同一份文本，编一次就够 */
const SCRIPT_CACHE_MAX = 100;

interface CompileResult {
  script: Script | null;
  error: string | null;
}

const compileCache = new Map<string, CompileResult>();

/**
 * 编译（带缓存）。
 * v0.11.8：此前每个请求要编译两遍——`validateRewriteScript` 里 `new Script` 做语法检查，
 * `runRewriteScript` 里再 `new Script` 执行。现在同一份代码只编译一次并复用。
 */
function compileCached(code: string): CompileResult {
  const hit = compileCache.get(code);
  if (hit) return hit;
  let result: CompileResult;
  try {
    result = {
      script: new Script(code, { filename: 'rewrite-script.js' }),
      error: null,
    };
  } catch (e) {
    result = {
      script: null,
      error: `脚本语法错误: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (compileCache.size >= SCRIPT_CACHE_MAX) compileCache.clear();
  compileCache.set(code, result);
  return result;
}

/** 清空编译缓存（单测隔离用） */
export function clearScriptCache(): void {
  compileCache.clear();
}

/** 保存时试编译：体积上限 + 语法检查。返回 null 表示合法。 */
export function validateRewriteScript(code: string): string | null {
  if (typeof code !== 'string' || !code.trim()) return null;
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    return `脚本超过 ${MAX_CODE_BYTES / 1024}KB 上限`;
  }
  return compileCached(code).error;
}

/** 深拷贝 + 冻结到指定深度，杜绝脚本反向修改宿主对象 */
function frozenSnapshot(value: unknown, depth = 0): unknown {
  if (value == null || typeof value !== 'object') return value;
  if (depth >= MAX_SNAPSHOT_DEPTH) return Object.freeze({});
  if (Array.isArray(value)) return Object.freeze(value.map((v) => frozenSnapshot(v, depth + 1)));
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_NAMES.has(k.toLowerCase())) continue;
    out[k] = frozenSnapshot(v, depth + 1);
  }
  return Object.freeze(out);
}

function safeJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 大小写不敏感定位头名 */
function findKey(headers: Record<string, string>, name: string): string | null {
  const lower = String(name ?? '').toLowerCase();
  if (!lower) return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

/**
 * 执行一段改写脚本。任何异常（超时/语法/运行时）一律吞掉，绝不影响转发。
 * 写操作直接落在 ws 上，执行后由调用方把 ws 的值回写到实际请求/响应。
 */
export function runRewriteScript(code: string, ctx: RewriteContext, ws: RewriteWorkspace): void {
  if (typeof code !== 'string' || !code.trim()) return;
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) return;
  const compiled = compileCached(code).script;
  if (!compiled) return;

  // ctx 只读快照：脚本内 ctx.xxx = ... 不会污染宿主（frozen + 独立对象）
  const snapshot = Object.freeze({
    method: ctx.method,
    path: ctx.path,
    query: frozenSnapshot(ctx.query),
    reqHeaders: frozenSnapshot(ctx.reqHeaders),
    resHeaders: frozenSnapshot(ctx.resHeaders),
    resBody: ctx.resBody,
    resJson: safeJson(ctx.resBody),
    user: ctx.user ? frozenSnapshot(ctx.user) : null,
    clientIp: ctx.clientIp,
    vars: frozenSnapshot(ctx.vars),
  });

  const api = {
    setHeader(dir: 'req' | 'res', name: string, value: string): void {
      const d = String(dir).toLowerCase() === 'req' ? 'req' : 'res';
      const key = String(name ?? '').toLowerCase();
      if (!key || FORBIDDEN_NAMES.has(key) || isProtectedHeader(d, key)) return;
      const target = d === 'req' ? ws.reqHeaders : ws.resHeaders;
      target[key] = String(value ?? '');
    },
    removeHeader(dir: 'req' | 'res', name: string): void {
      const d = String(dir).toLowerCase() === 'req' ? 'req' : 'res';
      const key = String(name ?? '').toLowerCase();
      if (!key || isProtectedHeader(d, key)) return;
      const target = d === 'req' ? ws.reqHeaders : ws.resHeaders;
      const found = findKey(target, key);
      if (found) delete target[found];
    },
    setBody(text: string): void {
      ws.resBodyBuf = String(text ?? '');
    },
    setVar(name: string, value: unknown): void {
      const key = String(name ?? '');
      if (!key || FORBIDDEN_NAMES.has(key.toLowerCase())) return;
      ws.vars[key] = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    },
  };

  // Object.create(null) 沙箱：没有原型链，拿不到 constructor 逃逸路径
  const sandbox: Record<string, unknown> = Object.create(null);
  sandbox.ctx = snapshot;
  sandbox.setHeader = api.setHeader;
  sandbox.removeHeader = api.removeHeader;
  sandbox.setBody = api.setBody;
  sandbox.setVar = api.setVar;
  sandbox.console = Object.freeze({ log() {}, warn() {}, error() {} });

  try {
    const context = createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    compiled.runInContext(context, {
      timeout: SCRIPT_TIMEOUT_MS,
      displayErrors: false,
    });
  } catch {
    /* 超时 / 运行时异常：吞掉，ws 上已完成的写操作保留 */
  }
}
