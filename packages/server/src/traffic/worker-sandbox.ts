/**
 * RP++ Workers 沙箱核心（纯逻辑，不依赖 Nest / Prisma，便于单元测试）。
 *
 * 脚本 API 对齐 mitmproxy addon 心智模型：
 *  - 注入全局 `flow`：{ request, response, metadata, kill() }
 *    · flow.request: { method, url, path, headers, content, text }
 *    · flow.response: { status_code, headers, content, text }（未产生时为 null）
 *    · headers 是大小写不敏感的类 Map，支持 get / set / 下标读写 / has / delete
 *    · flow.kill()：终止本次请求链
 *  - 通过 `addEventListener('request'|'response', fn)` 或顶层具名函数
 *    `function request(flow)` / `function response(flow)` 注册钩子（mitmproxy 经典写法）。
 *  - 兼容旧写法：顶层 `return` 值仍作为 result 返回；`__respond` 短路仍有效。
 *
 * 修复的旧限制：
 *  - KV 由适配层提供（可持久化），不再是进程内一次性 Map；
 *  - 支持 async 钩子 / Promise 返回值（await 并受总超时约束）；
 *  - 标准 Response（status / headers / text() / json() / arrayBuffer()）；
 *  - 超时可配（每次运行传 timeoutMs）。
 *
 * 安全边界：面向管理员自写脚本的 vm 沙箱，只防手滑不防恶意。
 * 不注入 require / process / Buffer；codeGeneration 关闭；fetch 走白名单受控转发。
 */

export interface FlowHeaders {
  get(name: string): string | null;
  set(name: string, value: string): void;
  has(name: string): boolean;
  delete(name: string): void;
  entries(): Array<[string, string]>;
  toObject(): Record<string, string>;
}

export interface FlowRequest {
  method: string;
  url: string;
  path: string;
  headers: FlowHeaders;
  content: string;
  text: string;
}

export interface FlowResponse {
  status_code: number;
  reason: string;
  headers: FlowHeaders;
  content: string;
  text: string;
}

export interface WorkerFlow {
  request: FlowRequest;
  response: FlowResponse | null;
  metadata: Record<string, unknown>;
  killed: boolean;
  kill(): void;
}

export interface KVAdapter {
  get(key: string): string | null;
  put(key: string, value: string): void;
  delete(key: string): void;
}

export interface FetchLike {
  (url: string, init?: unknown): Promise<{
    ok: boolean;
    status: number;
    headers: FlowHeaders;
    text(): Promise<string>;
    json(): Promise<unknown>;
  }>;
}

export interface SandboxInput {
  script: string;
  /** 请求上下文（会包装成 flow.request） */
  request: {
    method?: string;
    url?: string;
    path?: string;
    headers?: Record<string, string | number | string[] | undefined>;
    content?: string;
  };
  /** 钩子名：run 执行完后依次调用这些钩子的注册函数 */
  hooks?: Array<'request' | 'response'>;
  env?: Record<string, string>;
  kv: KVAdapter;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  name?: string;
}

export interface SandboxOutput {
  ok: boolean;
  /** 顶层 return / Promise resolve 的序列化结果 */
  result: string;
  logs: string[];
  error?: string;
  durationMs: number;
  /** 运行结束后的 flow 快照（供调用方读回改写结果） */
  flow: {
    request: { method: string; path: string; headers: Record<string, string>; content: string };
    response: { statusCode: number; headers: Record<string, string>; body: string } | null;
    killed: boolean;
  };
}

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_CODE_BYTES = 256 * 1024;

function stringify(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** 大小写不敏感的类 Map headers（mitmproxy Headers 心智模型） */
export function makeHeaders(initial: Record<string, string | number | string[] | undefined> = {}): FlowHeaders {
  const store = new Map<string, [string, string]>();
  for (const [k, v] of Object.entries(initial ?? {})) {
    if (v === undefined) continue;
    const value = Array.isArray(v) ? v.join(', ') : String(v);
    store.set(k.toLowerCase(), [k, value]);
  }
  return {
    get(name: string): string | null {
      return store.get(String(name).toLowerCase())?.[1] ?? null;
    },
    set(name: string, value: string): void {
      store.set(String(name).toLowerCase(), [String(name), String(value)]);
    },
    has(name: string): boolean {
      return store.has(String(name).toLowerCase());
    },
    delete(name: string): void {
      store.delete(String(name).toLowerCase());
    },
    entries(): Array<[string, string]> {
      return [...store.values()];
    },
    toObject(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const [k, v] of store.values()) out[k] = v;
      return out;
    },
  };
}

/**
 * 在受控 vm 沙箱中执行脚本。同步与 async 钩子都支持；总时长受 timeoutMs 约束（含异步等待）。
 */
export async function runInSandbox(input: SandboxInput): Promise<SandboxOutput> {
  const started = Date.now();
  const logs: string[] = [];
  const emptyFlowSnapshot: SandboxOutput['flow'] = {
    request: {
      method: String(input.request.method ?? 'GET').toUpperCase(),
      path: String(input.request.path ?? '/'),
      headers: {},
      content: String(input.request.content ?? ''),
    },
    response: null,
    killed: false,
  };

  if (!input.script || !input.script.trim()) {
    return { ok: true, result: '', logs, durationMs: 0, flow: emptyFlowSnapshot };
  }
  if (Buffer.byteLength(input.script, 'utf8') > MAX_CODE_BYTES) {
    return { ok: false, result: '', logs, error: `脚本超过 ${MAX_CODE_BYTES / 1024}KB 上限`, durationMs: 0, flow: emptyFlowSnapshot };
  }

  // 构造 flow（mitmproxy 风格）
  const reqHeaders = makeHeaders(input.request.headers);
  const request: FlowRequest = {
    method: String(input.request.method ?? 'GET').toUpperCase(),
    url: String(input.request.url ?? input.request.path ?? '/'),
    path: String(input.request.path ?? '/'),
    headers: reqHeaders,
    content: String(input.request.content ?? ''),
    get text() { return this.content; },
    set text(v: string) { this.content = String(v); },
  } as FlowRequest;

  let response: FlowResponse | null = null;
  const flowObj: WorkerFlow = {
    request,
    response: null,
    metadata: { ...(input.env ?? {}) },
    killed: false,
    kill() { flowObj.killed = true; },
  };
  Object.defineProperty(flowObj, 'response', {
    get: () => response,
    set: (v: FlowResponse | null) => { response = v; },
    configurable: true,
    enumerable: true,
  });
  const flow = flowObj;

  // 钩子注册表：addEventListener 或顶层 function request/response
  const listeners: Record<string, Array<(f: WorkerFlow) => unknown>> = { request: [], response: [] };
  const register = (name: string, fn: (f: WorkerFlow) => unknown) => {
    if ((name === 'request' || name === 'response') && typeof fn === 'function') listeners[name].push(fn);
  };

  const safeConsole = {
    log: (...args: unknown[]) => { logs.push(args.map(stringify).join(' ')); },
    info: (...args: unknown[]) => { logs.push(args.map(stringify).join(' ')); },
    warn: (...args: unknown[]) => { logs.push(`WARN ${args.map(stringify).join(' ')}`); },
    error: (...args: unknown[]) => { logs.push(`ERROR ${args.map(stringify).join(' ')}`); },
    debug: (...args: unknown[]) => { logs.push(args.map(stringify).join(' ')); },
  };

  // 标准 Response（mitmproxy 里脚本常构造响应短路）
  class StdResponse {
    status: number;
    statusText: string;
    headers: FlowHeaders;
    private body: string;
    constructor(body: unknown = null, init: Record<string, unknown> = {}) {
      this.body = body === null || body === undefined ? '' : stringify(body);
      this.status = typeof init.status === 'number' ? init.status : 200;
      this.statusText = String(init.statusText ?? '');
      this.headers = makeHeaders((init.headers ?? {}) as Record<string, string>);
    }
    /** 兼容 FlowResponse 字段名，便于直接赋值给 flow.response */
    get status_code(): number { return this.status; }
    get content(): string { return this.body; }
    async text(): Promise<string> { return this.body; }
    async json(): Promise<unknown> { return JSON.parse(this.body); }
    async arrayBuffer(): Promise<ArrayBuffer> { return new TextEncoder().encode(this.body).buffer; }
    static json(data: unknown, init: Record<string, unknown> = {}): StdResponse {
      return new StdResponse(JSON.stringify(data), { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
    }
    toJSON(): Record<string, unknown> {
      return { status: this.status, headers: this.headers.toObject(), body: this.body, __respond: true };
    }
  }

  const kvApi: KVAdapter = {
    get: (key: string) => input.kv.get(String(key)),
    put: (key: string, value: string) => input.kv.put(String(key), String(value)),
    delete: (key: string) => input.kv.delete(String(key)),
  };

  const sandbox: Record<string, unknown> = {
    // mitmproxy 风格全局：addEventListener 指向注册器（私有名避免与具名钩子冲突）
    flow,
    __onRequest: (fn: (f: WorkerFlow) => unknown) => register('request', fn),
    __onResponse: (fn: (f: WorkerFlow) => unknown) => register('response', fn),
    // 环境
    env: Object.freeze({ ...(input.env ?? {}) }),
    KV: kvApi,
    console: safeConsole,
    Response: StdResponse,
    fetch: input.fetchImpl ?? (async () => { throw new Error('fetch 未启用'); }),
    JSON, Math, Date, String, Number, Boolean, Array, Object, RegExp, Map, Set,
    Promise, Error, TypeError,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
    TextEncoder, TextDecoder,
  };

  const timeoutMs = Math.max(50, Math.min(30000, Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS));

  // 包装成 IIFE 以支持顶层 return；整个 IIFE（含用户脚本体）在 runInContext(timeout) 内执行，
  // 这样同步死循环会被 vm 的 timeout 中断，不会卡死进程。
  // 两种钩子写法都支持：
  //   1) addEventListener('request', fn) / addEventListener('response', fn)
  //   2) 顶层 function request(flow){...} / function response(flow){...}（mitmproxy 经典写法）
  const wrapped = `
    (async function(){
      var addEventListener = function(name, fn){
        if (name === 'request' && typeof fn === 'function') __onRequest(fn);
        else if (name === 'response' && typeof fn === 'function') __onResponse(fn);
      };
      var addListener = addEventListener;
      ${input.script}
      // 具名钩子：脚本顶层声明的 function request/response 会在此可见并注册
      if (typeof request === 'function') __onRequest(request);
      if (typeof response === 'function') __onResponse(response);
    })()
  `;

  const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`脚本执行超时（${ms}ms）`)), ms);
      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });

  try {
    const { Script, createContext } = await import('node:vm');
    const context = createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
      name: `worker:${input.name ?? 'sandbox'}`,
    });
    const script = new Script(wrapped, { filename: 'worker.js' });
    // 脚本体（含具名钩子声明与注册）在带 timeout 的 runInContext 内一次执行，返回值即脚本 return
    const maybeValue = script.runInContext(context, { timeout: timeoutMs });
    const value = await withTimeout(Promise.resolve(maybeValue), timeoutMs);

    // 依次执行注册的钩子（同步/异步均可）
    for (const hookName of input.hooks ?? []) {
      for (const fn of listeners[hookName] ?? []) {
        const hookValue = await withTimeout(Promise.resolve(fn(flow)), timeoutMs);
        if (hookValue && typeof hookValue === 'object' && '__respond' in (hookValue as Record<string, unknown>)) {
          const obj = hookValue as Record<string, unknown>;
          response = {
            status_code: typeof obj.status === 'number' ? obj.status : 200,
            reason: '',
            headers: makeHeaders((obj.headers ?? {}) as Record<string, string>),
            content: String(obj.body ?? ''),
            get text() { return this.content; },
            set text(v: string) { this.content = String(v); },
          } as FlowResponse;
        }
      }
    }

    // 如果顶层返回了 Response（含 __respond），也转成短路响应
    if (value && typeof value === 'object' && '__respond' in (value as Record<string, unknown>)) {
      const obj = value as Record<string, unknown>;
      if (!response) {
        response = {
          status_code: typeof obj.status === 'number' ? obj.status : 200,
          reason: '',
          headers: makeHeaders((obj.headers ?? {}) as Record<string, string>),
          content: String(obj.body ?? ''),
          get text() { return this.content; },
          set text(v: string) { this.content = String(v); },
        } as FlowResponse;
      }
    }

    const resultText = stringify(value);
    return {
      ok: true,
      result: resultText,
      logs,
      durationMs: Date.now() - started,
      flow: {
        request: { method: request.method, path: request.path, headers: reqHeaders.toObject(), content: request.content },
        response: response
          ? { statusCode: response.status_code, headers: response.headers.toObject(), body: response.content }
          : null,
        killed: flow.killed,
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      result: '',
      logs,
      error: msg,
      durationMs: Date.now() - started,
      flow: {
        request: { method: request.method, path: request.path, headers: reqHeaders.toObject(), content: request.content },
        response: null,
        killed: flow.killed,
      },
    };
  }
}
