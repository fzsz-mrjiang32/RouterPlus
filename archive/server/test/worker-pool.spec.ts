import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WorkerThreadPool } from '../src/traffic/worker-pool';

/**
 * 线程池集成测试：需要先 `pnpm --filter server build` 产出 dist/traffic/worker-runner.js。
 * 源码运行（vitest）默认没有该文件，此时整组跳过——生产/CI 构建后才会真正执行。
 */
const runnerPath = path.resolve(process.cwd(), 'dist/traffic/worker-runner.js');
const canRun = existsSync(runnerPath);
const originalRunner = process.env.WORKER_RUNNER_PATH;

if (canRun) process.env.WORKER_RUNNER_PATH = runnerPath;

afterAll(() => {
  if (originalRunner === undefined) delete process.env.WORKER_RUNNER_PATH;
  else process.env.WORKER_RUNNER_PATH = originalRunner;
});

describe.skipIf(!canRun)('WorkerThreadPool（worker_threads 执行）', () => {
  it('执行脚本、收集日志并回传 KV 变更', async () => {
    const pool = WorkerThreadPool.create();
    expect(pool).not.toBeNull();
    try {
      const out = await pool!.run({
        script: `KV.put('k', 'v'); console.log('hi'); return 42;`,
        request: { method: 'GET', path: '/x' },
        hooks: [],
        env: {},
        kvEntries: [],
        timeoutMs: 2000,
        name: 't1',
      });
      expect(out.ok).toBe(true);
      expect(out.result).toBe('42');
      expect(out.logs).toContain('hi');
      expect(out.kvWrites).toEqual({ k: 'v' });
      expect(out.kvDeletes).toEqual([]);
    } finally {
      pool!.destroy();
    }
  });

  it('同步死循环被超时中断，且线程池可继续服务', async () => {
    const pool = WorkerThreadPool.create();
    expect(pool).not.toBeNull();
    try {
      const out = await pool!.run({
        script: `while (true) {}`,
        request: { method: 'GET', path: '/hang' },
        hooks: [],
        env: {},
        kvEntries: [],
        timeoutMs: 120,
        name: 't2',
      });
      expect(out.ok).toBe(false);
      expect(String(out.error)).toMatch(/超时|timed out/i);

      // 同一池子继续跑一个正常脚本，验证 worker 没有被拖垮
      const ok = await pool!.run({
        script: `return 'alive';`,
        request: { method: 'GET', path: '/ok' },
        hooks: [],
        env: {},
        kvEntries: [],
        timeoutMs: 2000,
        name: 't3',
      });
      expect(ok.ok).toBe(true);
      expect(ok.result).toBe('alive');
    } finally {
      pool!.destroy();
    }
  }, 15_000);

  it('并行任务都能拿到各自结果', async () => {
    const pool = WorkerThreadPool.create();
    expect(pool).not.toBeNull();
    try {
      const results = await Promise.all(
        [1, 2, 3, 4].map((n) =>
          pool!.run({
            script: `return ${n} * 10;`,
            request: { method: 'GET', path: '/n' },
            hooks: [],
            env: {},
            kvEntries: [],
            timeoutMs: 2000,
            name: `p${n}`,
          }),
        ),
      );
      expect(results.map((r) => r.result)).toEqual(['10', '20', '30', '40']);
    } finally {
      pool!.destroy();
    }
  });
});
