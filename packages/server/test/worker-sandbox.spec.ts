import { describe, expect, it } from 'vitest';
import { makeHeaders, runInSandbox, type KVAdapter } from '../src/traffic/worker-sandbox';

/** 内存 KV 适配器（测试用；生产由 WorkerService 提供持久化适配器） */
function memKv(): KVAdapter {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null,
    put: (k, v) => { m.set(k, v); },
    delete: (k) => { m.delete(k); },
  };
}

const baseInput = {
  request: { method: 'GET', path: '/api/test', headers: { 'X-Foo': 'bar' }, content: '' },
  kv: memKv(),
  timeoutMs: 1000,
};

describe('Worker 沙箱：mitmproxy 风格 headers', () => {
  it('大小写不敏感 get/set', () => {
    const h = makeHeaders({ 'Content-Type': 'application/json' });
    expect(h.get('content-type')).toBe('application/json');
    expect(h.get('CONTENT-TYPE')).toBe('application/json');
    h.set('x-new', '1');
    expect(h.get('X-NEW')).toBe('1');
    expect(h.has('X-NEW')).toBe(true);
    h.delete('X-NEW');
    expect(h.has('x-new')).toBe(false);
  });
});

describe('Worker 沙箱：flow.request 读取与改写', () => {
  it('顶层脚本可读 flow.request 并 return 值', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `return flow.request.method + ' ' + flow.request.path;`,
    });
    expect(out.ok).toBe(true);
    expect(out.result).toContain('GET /api/test');
  });

  it('addEventListener(request) 改写请求头写回 flow 快照', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `addEventListener('request', f => { f.request.headers.set('x-rp', 'yes'); });`,
      hooks: ['request'],
    });
    expect(out.ok).toBe(true);
    expect(out.flow.request.headers['x-rp']).toBe('yes');
  });

  it('具名 request(flow) 钩子被识别执行', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `function request(flow) { console.log('hook', flow.request.path); }`,
      hooks: ['request'],
    });
    expect(out.ok).toBe(true);
    expect(out.logs.join(' ')).toContain('/api/test');
  });
});

describe('Worker 沙箱：flow.response 短路与 kill', () => {
  it('new Response 短路回包', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `addEventListener('request', f => {
        f.response = new Response(JSON.stringify({ok:true}), { status: 201, headers: { 'content-type': 'application/json' } });
      });`,
      hooks: ['request'],
    });
    expect(out.ok).toBe(true);
    expect(out.flow.response).not.toBeNull();
    expect(out.flow.response!.statusCode).toBe(201);
    expect(out.flow.response!.body).toContain('ok');
  });

  it('flow.kill() 标记终止', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `addEventListener('request', f => { f.kill(); });`,
      hooks: ['request'],
    });
    expect(out.ok).toBe(true);
    expect(out.flow.killed).toBe(true);
  });
});

describe('Worker 沙箱：KV / async / 标准 Response / 超时', () => {
  it('KV 读写删除走适配器', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `KV.put('k', 'v'); const a = KV.get('k'); KV.delete('k'); return a + ':' + (KV.get('k') === null);`,
      kv: memKv(),
    });
    expect(out.result).toContain('v:true');
  });

  it('支持 async 钩子与 await', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `addEventListener('request', async f => {
        const v = await Promise.resolve(42);
        console.log('async', v);
      });`,
      hooks: ['request'],
    });
    expect(out.ok).toBe(true);
    expect(out.logs.join(' ')).toContain('42');
  });

  it('标准 Response 的 json()/text()', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `const r = new Response('{"a":1}'); return await r.json().then(x => x.a);`,
    });
    expect(out.result).toContain('1');
  });

  it('同步死循环被超时中断', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `while (true) {}`,
      timeoutMs: 200,
    });
    expect(out.ok).toBe(false);
    expect(out.error).toBeTruthy();
  });

  it('无 require / process', async () => {
    const out = await runInSandbox({
      ...baseInput,
      script: `return typeof require + ',' + typeof process;`,
    });
    expect(out.result).toContain('undefined,undefined');
  });
});
