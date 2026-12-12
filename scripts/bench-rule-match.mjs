#!/usr/bin/env node
/**
 * TS 规则匹配基准（线上行为基准 / 迁移对照）。
 *
 * 目的：给「Rust 重写到底快多少」一个可复现的数字，而不是拍脑袋。
 * 与 Rust 侧 `packages/engine/examples/bench_rule_match.rs` 使用**同样的规则生成逻辑
 * 和同样的请求集合**，两边的 ns/req 可以直接对照。
 *
 * 用法：
 *   pnpm --filter server build && node scripts/bench-rule-match.mjs
 *
 * 注意：这里测的是纯匹配（不含转发、不含 DB）。Node 侧还有 JIT 预热，
 * 已用 warmup + 多轮中位数抵消。
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const { isRuleMatch } = await import(resolve(root, 'packages/server/dist/common/rule-match.js'));

const ROUNDS = 7;
const WARMUP = 20;
const BATCH = 50; // Node 慢，批次小一点，避免跑太久

const SEGS = ['api', 'v1', 'v2', 'users', 'admin', 'static', 'assets', 'health', 'order', 'pay'];

function buildRules(n, globalEvery) {
  const rules = [];
  for (let i = 0; i < n; i += 1) {
    const a = SEGS[i % SEGS.length];
    const b = SEGS[(i * 7 + 3) % SEGS.length];
    let matchPath;
    let matchMethod;
    if (i % globalEvery === 0) {
      matchPath = '*';
      matchMethod = '*';
    } else {
      switch (i % 5) {
        case 0: matchPath = `/${a}/${b}`; matchMethod = '*'; break;
        case 1: matchPath = `/${a}/*`; matchMethod = 'GET'; break;
        case 2: matchPath = `*/${b}`; matchMethod = 'POST'; break;
        case 3: matchPath = `/${a}/${b}/${i}`; matchMethod = 'GET,POST'; break;
        default: matchPath = `/${a}/*.${b}`; matchMethod = '*';
      }
    }
    rules.push({ id: `r${String(i).padStart(4, '0')}`, matchPath, matchMethod, enabled: true });
  }
  return rules;
}

const PATHS = [
  ['GET', '/api/users'],
  ['GET', '/api/v1/users/42'],
  ['POST', '/api/order'],
  ['GET', '/static/app.js'],
  ['GET', '/assets/main.css'],
  ['GET', '/health'],
  ['GET', '/'],
  ['GET', '/api/v2/pay/12345'],
  ['DELETE', '/api/users/7'],
  ['GET', '/very/long/tail/path/that/does/not/match/anything'],
];

function median(samples) {
  const s = [...samples].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function measure(rules) {
  const run = () => {
    let hits = 0;
    for (let k = 0; k < BATCH; k += 1) {
      for (const [method, path] of PATHS) {
        for (const rule of rules) {
          if (isRuleMatch(rule, method, path)) hits += 1;
        }
      }
    }
    return hits;
  };
  for (let i = 0; i < WARMUP; i += 1) run();
  const samples = [];
  let sink = 0;
  for (let i = 0; i < ROUNDS; i += 1) {
    const t = process.hrtime.bigint();
    sink += run();
    samples.push(Number(process.hrtime.bigint() - t) / 1e9);
  }
  if (sink < 0) console.log('unreachable');
  return median(samples);
}

console.log(`TS 规则匹配基准：每轮 ${PATHS.length * BATCH} 次请求，取 ${ROUNDS} 轮中位数\n`);
console.log('    规则数    ns/req         req/s');
for (const [label, globalEvery] of [['path-scoped', 20], ['glob-heavy', 3]]) {
  console.log(`-- ${label} --`);
  for (const n of [10, 100, 1000, 5000]) {
    const rules = buildRules(n, globalEvery);
    const secs = measure(rules);
    const perReq = secs / (PATHS.length * BATCH);
    console.log(`${String(n).padStart(8)}  ${(perReq * 1e9).toFixed(0).padStart(8)}  ${(1 / perReq).toFixed(0).padStart(12)}`);
  }
}
