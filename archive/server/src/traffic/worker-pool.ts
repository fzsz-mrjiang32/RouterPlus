/**
 * Worker 脚本线程池（v2.0.0-a2）。
 *
 * 背景：旧实现用 `node:vm` 在**主事件循环**里跑用户脚本。vm 的 timeout 只能中断
 * 同步死循环；一次重计算 / 同步大循环仍然会把整个数据面卡住（所有请求一起排队）。
 * 把脚本放进 `worker_threads` 后，每个脚本有独立事件循环，主线程只做消息收发。
 *
 * 设计要点：
 * - 常驻 worker + 任务队列，避免每请求 spawn 线程（线程启动 ~10-30ms，热路径不可接受）；
 * - 每个任务有兜底超时；超时直接 terminate 并补一个新 worker（vm 的 timeout 对
 *   `await new Promise(()=>{})` 这类挂起无效，只能整线程回收）；
 * - worker 崩溃/退出：当前任务立即失败，槽位自动重建；
 * - 队列有上限：满了直接拒绝，调用方降级放行，绝不无限堆积内存；
 * - 构建产物缺失（vitest 跑 src、未 build）时 `create()` 返回 null，调用方回退进程内执行。
 */
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fork, type ChildProcess } from 'node:child_process';

export interface WorkerRunRequest {
  script: string;
  request: {
    method?: string;
    url?: string;
    path?: string;
    headers?: Record<string, string | number | string[] | undefined>;
    content?: string;
  };
  hooks: Array<'request' | 'response'>;
  env: Record<string, string>;
  kvEntries: Array<[string, string]>;
  timeoutMs: number;
  name: string;
}

export interface WorkerRunResponse {
  ok: boolean;
  result: string;
  logs: string[];
  error?: string;
  durationMs: number;
  flow: {
    request: { method: string; path: string; headers: Record<string, string>; content: string };
    response: { statusCode: number; headers: Record<string, string>; body: string } | null;
    killed: boolean;
  };
  /** 本次运行产生的 KV 写入（由主线程落库，worker 线程不直接访问 Prisma） */
  kvWrites: Record<string, string>;
  /** 本次运行删除的 KV 键 */
  kvDeletes: string[];
}

interface Task {
  id: number;
  payload: WorkerRunRequest;
  resolve: (value: WorkerRunResponse) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * v2.0.0-a14：runner 宿主句柄。worker_threads 与 child_process 都提供
 * 消息/错误/退出/终止能力，用统一接口抹平差异，池的调度逻辑无需分叉。
 */
interface RunnerHandle {
  post(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): void;
  onError(cb: (err: Error) => void): void;
  onExit(cb: (code: number | null) => void): void;
  terminate(): Promise<number> | void;
}

function wrapThread(worker: Worker): RunnerHandle {
  return {
    post: (m) => worker.postMessage(m),
    onMessage: (cb) => worker.on('message', cb),
    onError: (cb) => worker.on('error', cb),
    onExit: (cb) => worker.on('exit', cb),
    terminate: () => worker.terminate(),
  };
}

function wrapProcess(child: ChildProcess): RunnerHandle {
  return {
    post: (m) => {
      child.send?.(m as Parameters<NonNullable<ChildProcess['send']>>[0]);
    },
    onMessage: (cb) => child.on('message', cb),
    onError: (cb) => child.on('error', cb),
    onExit: (cb) => child.on('exit', (code) => cb(code)),
    terminate: () => {
      child.kill('SIGTERM');
    },
  };
}

interface Slot {
  worker: RunnerHandle;
  task: Task | null;
  /** 线程/进程创建时间，用于识别「刚启动就退出」的坏 runner，避免无限重建 */
  spawnedAt: number;
}

/** 定位编译后的 runner 入口；不存在则说明当前是源码运行（vitest），返回 null 走回退。 */
function resolveRunnerPath(): string | null {
  const override = process.env.WORKER_RUNNER_PATH?.trim();
  if (override && existsSync(override)) return override;
  const candidate = path.join(__dirname, 'worker-runner.js');
  return existsSync(candidate) ? candidate : null;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export class WorkerThreadPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private seq = 0;
  private destroyed = false;
  /** 连续「启动即失败」次数；达到上限后停用线程池，调用方回退进程内 */
  private spawnFailures = 0;

  private constructor(
    private readonly size: number,
    private readonly runnerPath: string,
    private readonly maxQueue: number,
  ) {
    for (let i = 0; i < size; i += 1) this.spawn();
  }

  /** 创建线程池；runner 不可用 / 线程启动失败时返回 null（调用方回退进程内）。 */
  static create(): WorkerThreadPool | null {
    const runnerPath = resolveRunnerPath();
    if (!runnerPath) return null;
    const cpu = (() => {
      try {
        return availableParallelism();
      } catch {
        return 4;
      }
    })();
    const size = clamp(Number(process.env.WORKER_POOL_SIZE) || Math.min(4, Math.max(1, cpu - 1)), 1, 16);
    const maxQueue = clamp(Number(process.env.WORKER_QUEUE_MAX) || size * 32, 8, 4096);
    try {
      return new WorkerThreadPool(size, runnerPath, maxQueue);
    } catch {
      return null;
    }
  }

  /** 队列长度（诊断用） */
  get pending(): number {
    return this.queue.length;
  }

  /** 常驻 worker 数（诊断用） */
  get workerCount(): number {
    return this.slots.length;
  }

  /** 线程池是否仍可用；runner 连续启动失败后会变为 false，调用方应回退进程内 */
  get available(): boolean {
    return !this.destroyed;
  }

  run(payload: WorkerRunRequest): Promise<WorkerRunResponse> {
    if (this.destroyed) return Promise.reject(new Error('worker 线程池已关闭'));
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new Error(`worker 线程池繁忙（队列 ${this.queue.length}/${this.maxQueue}）`));
    }
    return new Promise<WorkerRunResponse>((resolve, reject) => {
      this.queue.push({ id: ++this.seq, payload, resolve, reject, timer: null });
      this.dispatch();
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const task of this.queue.splice(0)) {
      task.reject(new Error('worker 线程池已关闭'));
    }
    for (const slot of this.slots.splice(0)) {
      if (slot.task) {
        if (slot.task.timer) clearTimeout(slot.task.timer);
        slot.task.reject(new Error('worker 线程池已关闭'));
        slot.task = null;
      }
      void slot.worker.terminate();
    }
  }

  private spawn(): void {
    if (this.destroyed) return;
    // v2.0.0-a14：默认 worker_threads（低延迟）；WORKER_ISOLATION=process 时
    // 用 child_process.fork 做 OS 进程级强隔离（每个 worker 独立 V8 堆与 GC）。
    const processMode = process.env.WORKER_ISOLATION?.trim().toLowerCase() === 'process';
    let handle: RunnerHandle;
    let kind: string;
    if (processMode) {
      const child = fork(this.runnerPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      handle = wrapProcess(child);
      kind = '进程';
    } else {
      handle = wrapThread(new Worker(this.runnerPath));
      kind = '线程';
    }
    const slot: Slot = { worker: handle, task: null, spawnedAt: Date.now() };
    this.slots.push(slot);
    handle.onMessage((msg: unknown) => this.onMessage(slot, msg));
    handle.onError((err: Error) => this.failSlot(slot, err instanceof Error ? err : new Error(String(err))));
    handle.onExit((code) => {
      if (this.destroyed) return;
      this.failSlot(slot, new Error(`worker ${kind}退出 code=${code}`), true);
    });
  }

  private onMessage(slot: Slot, msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { type?: string; id?: number; ok?: boolean };
    if (m.type !== 'result' || typeof m.id !== 'number') return;
    const task = slot.task;
    if (!task || task.id !== m.id) return;
    this.settle(slot, task, null, msg as WorkerRunResponse);
  }

  private settle(slot: Slot, task: Task, err: Error | null, value?: WorkerRunResponse): void {
    if (task.timer) clearTimeout(task.timer);
    slot.task = null;
    if (err) task.reject(err);
    else {
      // 成功完成一次任务说明 runner 与沙箱都是健康的，重置启动失败计数
      this.spawnFailures = 0;
      task.resolve(value as WorkerRunResponse);
    }
    this.dispatch();
  }

  /** 失败当前任务并从池中移除该槽位，再补一个新 worker */
  private failSlot(slot: Slot, err: Error, exited = false): void {
    const idx = this.slots.indexOf(slot);
    if (idx < 0) return;
    this.slots.splice(idx, 1);
    const task = slot.task;
    slot.task = null;
    if (task) {
      if (task.timer) clearTimeout(task.timer);
      task.reject(err);
    }
    if (!exited) void slot.worker.terminate();

    // 启动即退出 / 空转退出：runner 本身有问题（语法错误、缺依赖）。
    // 连续 3 次就停用线程池，避免「退出→重建→再退出」的 CPU 空转。
    const young = Date.now() - slot.spawnedAt < 2_000;
    if (!task || young) {
      this.spawnFailures += 1;
      if (this.spawnFailures >= 3) {
        this.destroyed = true;
        for (const t of this.queue.splice(0)) {
          if (t.timer) clearTimeout(t.timer);
          t.reject(new Error('worker 线程池不可用（runner 连续启动失败）'));
        }
        return;
      }
    } else {
      this.spawnFailures = 0;
    }

    if (!this.destroyed) this.spawn();
    this.dispatch();
  }

  private onTimeout(slot: Slot): void {
    const task = slot.task;
    if (!task) return;
    // 超时是脚本行为，不是 runner 启动失败：把 spawnedAt 归零，避免计入 spawnFailures
    slot.spawnedAt = 0;
    // 整线程回收：vm 的 timeout 对挂起的 Promise 无效，不能只 reject
    this.failSlot(slot, new Error(`脚本执行超时（${task.payload.timeoutMs}ms）`));
  }

  private dispatch(): void {
    if (this.destroyed) return;
    for (const slot of this.slots) {
      if (slot.task || this.queue.length === 0) continue;
      const task = this.queue.shift() as Task;
      slot.task = task;
      slot.worker.post({ type: 'run', id: task.id, payload: task.payload });
      task.timer = setTimeout(() => this.onTimeout(slot), task.payload.timeoutMs + 1_000);
      task.timer.unref?.();
    }
  }
}
