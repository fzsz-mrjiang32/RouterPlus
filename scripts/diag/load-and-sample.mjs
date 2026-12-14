#!/usr/bin/env node
/**
 * 真实负载 + 内存/CPU 采样诊断工具（内存泄漏 / CPU 占用排查）。
 *
 * 为什么不用 heapdump/clinic：容器里没有原生插件编译链，且我们关心的核心问题很简单——
 * 「持续流量下 RSS / 堆是否单调增长不回落」以及「CPU 是否空转」。用进程自带的
 * /proc/<pid>/status(VmRSS) + /proc/<pid>/stat(utime+stime) 采样即可，零依赖、可长期跑。
 *
 * 负载分两类（可组合）：
 *   1) SSE 长连接：反复触发 traffic.stats() 的 24h 聚合（前端概览每 3 秒一帧的真实路径）；
 *      连接数周期性「建立→断开」，专门暴露未清理的定时器/监听器泄漏。
 *   2) 高频 /health：压基础路由与事件循环，观察 CPU 与 GC 抖动。
 *
 * 用法：
 *   node scripts/diag/load-and-sample.mjs \
 *     --url http://127.0.0.1:18080 --pid <node进程pid> --seconds 60 \
 *     --sse 20 --health-concurrency 8 --rotate-every 8 --interval 2
 *
 * 输出：每 --interval 秒一行样本（rssMB / heapUsedMB / cpu% / 连接数），
 *       结尾给出 rss 首末差与线性拟合斜率（MB/min），斜率显著>0 即疑似泄漏。
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const baseUrl = arg('url', 'http://127.0.0.1:18080');
const pid = Number(arg('pid', '0'));
const seconds = Number(arg('seconds', '60')) || 60;
const sseCount = Number(arg('sse', '20')) || 0;
const healthConcurrency = Number(arg('health-concurrency', '8')) || 0;
const rotateEvery = Number(arg('rotate-every', '8')) || 8;
const intervalMs = (Number(arg('interval', '2')) || 2) * 1000;

const url = new URL(baseUrl);
const hostname = url.hostname;
const port = url.port || 80;

function readProc(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rssKbMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const rssKB = rssKbMatch ? Number(rssKbMatch[1]) : 0;
    // VmHWM 峰值 RSS 也读出来，帮助判断是否只是偶发抖动
    const hwmMatch = status.match(/^VmHWM:\s+(\d+)\s+kB/m);
    const hwmKB = hwmMatch ? Number(hwmMatch[1]) : 0;
    // stat: pid (comm) state ppid ... utime(14) stime(15)，comm 可能含空格括号，取最后一个 ')'
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const utime = Number(fields[11]); // state 之后第12项 = utime
    const stime = Number(fields[12]);
    return { rssMB: rssKB / 1024, hwmMB: hwmKB / 1024, ticks: utime + stime };
  } catch {
    return null;
  }
}

const HZ = 100; // Linux USER_HZ 通常为 100

function healthOnce() {
  return new Promise((resolve) => {
    const req = http.get({ hostname, port, path: '/health', agent: false, timeout: 3000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

let sseOpen = 0;
let sseFrames = 0;
let healthOk = 0;
let healthErr = 0;
const sockets = [];

function openSse() {
  const req = http.get(
    { hostname, port, path: '/_console/events', headers: { accept: 'text/event-stream' }, timeout: 0 },
    (res) => {
      sseOpen += 1;
      res.setEncoding('utf8');
      res.on('data', () => { sseFrames += 1; });
      const cleanup = () => { sseOpen = Math.max(0, sseOpen - 1); };
      res.on('close', cleanup);
      res.on('error', cleanup);
    },
  );
  req.on('error', () => {});
  sockets.push(req);
  return req;
}

function closeAllSse() {
  for (const s of sockets.splice(0)) {
    try { s.destroy(); } catch { /* ignore */ }
  }
}

async function main() {
  console.log(`[diag] target=${baseUrl} pid=${pid} seconds=${seconds} sse=${sseCount} healthConc=${healthConcurrency}`);
  const start = Date.now();
  let prev = readProc(pid);
  const samples = [];

  // 健康检查并发循环
  let healthRunning = true;
  const healthLoops = [];
  for (let i = 0; i < healthConcurrency; i += 1) {
    healthLoops.push((async () => {
      while (healthRunning) {
        const ok = await healthOnce();
        if (ok) healthOk += 1; else healthErr += 1;
      }
    })());
  }

  // SSE 连接：周期性全部断开重连，暴露清理问题
  let rotateTimer = null;
  if (sseCount > 0) {
    for (let i = 0; i < sseCount; i += 1) openSse();
    rotateTimer = setInterval(() => {
      closeAllSse();
      for (let i = 0; i < sseCount; i += 1) openSse();
    }, rotateEvery * 1000);
  }

  // 采样循环
  const sample = async () => {
    const now = readProc(pid);
    const wallS = (Date.now() - start) / 1000;
    if (now && prev) {
      const cpuPct = ((now.ticks - prev.ticks) / HZ / (intervalMs / 1000)) * 100;
      const s = { t: +wallS.toFixed(1), rss: +now.rssMB.toFixed(1), hwm: +now.hwmMB.toFixed(1), cpu: +cpuPct.toFixed(1), sse: sseOpen };
      samples.push(s);
      console.log(`[sample] t=${s.t}s rss=${s.rss}MB hwm=${s.hwm}MB cpu=${s.cpu}% sse=${s.sse} frames=${sseFrames} health=${healthOk}/${healthErr}`);
    }
    prev = now;
  };
  const sampleTimer = setInterval(sample, intervalMs);
  await sample();

  await new Promise((r) => setTimeout(r, seconds * 1000));

  clearInterval(sampleTimer);
  if (rotateTimer) clearInterval(rotateTimer);
  healthRunning = false;
  closeAllSse();
  await Promise.allSettled(healthLoops);

  // 结论：用「稳态窗口」判定，跳过启动预热期（默认前 4 秒 JIT/堆爬升，不算泄漏）。
  // 只看预热后的斜率与首末差，避免把一次性堆增长误报成泄漏。
  const warmupSec = Number(arg('warmup', '4')) || 4;
  const steady = samples.filter((s) => s.t >= warmupSec);
  if (steady.length >= 2) {
    const first = steady[0];
    const last = steady[steady.length - 1];
    const n = steady.length;
    const meanT = steady.reduce((a, s) => a + s.t, 0) / n;
    const meanR = steady.reduce((a, s) => a + s.rss, 0) / n;
    let num = 0, den = 0;
    for (const s of steady) { num += (s.t - meanT) * (s.rss - meanR); den += (s.t - meanT) ** 2; }
    const slopePerSec = den > 0 ? num / den : 0;
    const slopePerMin = slopePerSec * 60;
    const avgCpu = steady.reduce((a, s) => a + s.cpu, 0) / n;
    const delta = last.rss - first.rss;
    console.log('\n[result] (steady window t>=' + warmupSec + 's)');
    console.log(`  rss: ${first.rss}MB -> ${last.rss}MB (Δ ${delta.toFixed(1)}MB over ${(last.t - first.t).toFixed(0)}s), peak ${last.hwm}MB`);
    console.log(`  rss slope: ${slopePerMin.toFixed(2)} MB/min`);
    console.log(`  avg cpu: ${avgCpu.toFixed(1)}%`);
    console.log(`  sse frames: ${sseFrames}, health ok/err: ${healthOk}/${healthErr}`);
    // 判据用斜率（MB/min）：>5 疑似泄漏；1~5 观察；<1 正常。短窗口 Δ 仅作参考。
    const verdict = slopePerMin > 5 ? 'SUSPECT_LEAK (斜率>5MB/min)' : slopePerMin > 1 ? 'WATCH (1~5MB/min，需更长观察)' : 'OK (<1MB/min)';
    console.log(`  verdict: ${verdict}`);
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
