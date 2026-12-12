/**
 * Worker 线程入口（v2.0.0-a2）。
 *
 * 只做三件事：
 *   1. 接收主线程发来的 { type:'run', id, payload }；
 *   2. 在**本线程**的 vm 沙箱里执行脚本（独立事件循环，不阻塞主线程）；
 *   3. 把结果 + KV 变更回传，由主线程负责落库。
 *
 * 这里刻意不 import Nest / Prisma：worker 线程只跑纯逻辑，数据库写入统一回主线程，
 * 避免多线程同时操作 Prisma 连接池。
 */
import { parentPort } from 'node:worker_threads';
import { runInSandbox, type KVAdapter, type SandboxInput } from './worker-sandbox';
import { createSafeFetch } from './worker-net';
import type { WorkerRunRequest, WorkerRunResponse } from './worker-pool';

if (!parentPort) {
  throw new Error('worker-runner 必须在 worker_threads 中运行');
}
const port = parentPort;

function errorResponse(err: unknown, request: WorkerRunRequest): WorkerRunResponse {
  return {
    ok: false,
    result: '',
    logs: [],
    error: err instanceof Error ? err.message : String(err),
    durationMs: 0,
    flow: {
      request: {
        method: String(request.request.method ?? 'GET').toUpperCase(),
        path: String(request.request.path ?? '/'),
        headers: {},
        content: String(request.request.content ?? ''),
      },
      response: null,
      killed: false,
    },
    kvWrites: {},
    kvDeletes: [],
  };
}

async function runOne(payload: WorkerRunRequest): Promise<WorkerRunResponse> {
  // KV 快照在 worker 内是普通 Map；写操作先记账，运行结束后由主线程统一落库。
  const map = new Map<string, string>(payload.kvEntries);
  const writes: Record<string, string> = {};
  const deletes = new Set<string>();
  const kv: KVAdapter = {
    get: (key: string) => map.get(key) ?? null,
    put: (key: string, value: string) => {
      map.set(key, value);
      writes[key] = value;
      deletes.delete(key);
    },
    delete: (key: string) => {
      map.delete(key);
      deletes.add(key);
      delete writes[key];
    },
  };

  const input: SandboxInput = {
    script: payload.script,
    request: payload.request,
    hooks: payload.hooks,
    env: payload.env,
    kv,
    fetchImpl: createSafeFetch(),
    timeoutMs: payload.timeoutMs,
    name: payload.name,
  };
  const out = await runInSandbox(input);
  return {
    ...out,
    kvWrites: writes,
    kvDeletes: [...deletes],
  };
}

port.on('message', (msg: unknown) => {
  if (!msg || typeof msg !== 'object') return;
  const m = msg as { type?: string; id?: number; payload?: WorkerRunRequest };
  if (m.type !== 'run' || typeof m.id !== 'number' || !m.payload) return;
  const id = m.id;
  const payload = m.payload;
  void runOne(payload).then(
    (res) => port.postMessage({ type: 'result', id, ...res }),
    (err) => port.postMessage({ type: 'result', id, ...errorResponse(err, payload) }),
  );
});
