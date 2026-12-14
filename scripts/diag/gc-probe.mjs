#!/usr/bin/env node
/**
 * 通过 Node inspector (CDP) 在目标进程内强制 GC 并读取真实堆占用。
 * 配合 load-and-sample.mjs 使用，做「压测前 GC 基线 → 压测 → 压测后 GC」对比：
 *   - 强制 GC 后 heapUsed 回落到基线附近 → 无泄漏（对象都能回收）；
 *   - 强制 GC 后 heapUsed 仍显著高于基线且逐轮抬升 → 疑似泄漏（对象被意外持有）。
 *
 * 目标进程需以 node --expose-gc --inspect=<port> 启动。
 * 用法：node scripts/diag/gc-probe.mjs --port 9239 [--label before]
 */
const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 9239;
const label = process.argv[process.argv.indexOf('--label') + 1] || 'probe';

async function main() {
  // 找 inspector 页面 target 的 webSocketDebuggerUrl
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const target = targets.find((t) => t.type === 'node' || t.type === 'page') || targets[0];
  if (!target) throw new Error('no inspector target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const call = (method, params = {}) => new Promise((res) => {
    const myId = ++id;
    pending.set(myId, res);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });

  // 强制全量 GC（进程需 --expose-gc）
  await call('HeapProfiler.collectGarbage');
  await call('HeapProfiler.collectGarbage');
  // 读内存：CDP 的 Memory.getDOMCounters 不含 JS 堆，用 Runtime.evaluate process.memoryUsage()
  const r = await call('Runtime.evaluate', {
    expression: 'JSON.stringify(process.memoryUsage())',
    returnByValue: true,
  });
  const usage = JSON.parse(r.result.result.value);
  const mb = (n) => (n / 1024 / 1024).toFixed(1);
  console.log(`[gc:${label}] heapUsed=${mb(usage.heapUsed)}MB heapTotal=${mb(usage.heapTotal)}MB rss=${mb(usage.rss)}MB external=${mb(usage.external)}MB arrayBuffers=${mb(usage.arrayBuffers)}MB`);
  ws.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
