#!/usr/bin/env node
/**
 * 生成「规则匹配语义对照」夹具：用 TS 实现（线上行为基准）算出期望结果，
 * 供 Rust 引擎的 tests/rule_parity.rs 逐条比对。
 *
 * 为什么要这个脚本：
 * Rust 重写最大的风险不是性能，而是**悄悄改了语义**。RouterPlus 的规则匹配有
 * 一堆历史兼容口径（空路径=根路径、`api/*` 不含 `api`、大小写不敏感、多方法、
 * `?` 单字符……）。这里把 TS 的判定结果固化成数据，Rust 侧只能"对齐"，不能"发挥"。
 *
 * 用法：
 *   pnpm --filter server build && node scripts/gen-rule-parity.mjs
 * 产物：packages/engine/tests/fixtures/rule_parity.json
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const { toEngineRules } = await import(resolve(root, 'packages/server/dist/engine/rule-map.js'));
const { isRuleMatch } = await import(resolve(root, 'packages/server/dist/common/rule-match.js'));

/* ---------------- 确定性随机（固定种子，夹具可复现） ---------------- */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261212);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

/* ---------------- 手工用例：把历史坑全部覆盖 ---------------- */
const HAND_RULES = [
  { id: 'h01', matchMethod: '*', matchPath: '*', action: 'pass' },
  { id: 'h02', matchMethod: '*', matchPath: '', action: 'block' }, // 空 = 根路径
  { id: 'h03', matchMethod: '*', matchPath: '/', action: 'mock', mockStatus: 200, mockBody: 'root' },
  { id: 'h04', matchMethod: '*', matchPath: '/*', action: 'pass' }, // 归一化为 *
  { id: 'h05', matchMethod: 'GET', matchPath: '/api/*', action: 'block' },
  { id: 'h06', matchMethod: 'GET,POST', matchPath: 'api/v1/*', action: 'mock', mockStatus: 201, mockBody: 'v1' },
  { id: 'h07', matchMethod: '', matchPath: '*.js', action: 'drop' },
  { id: 'h08', matchMethod: 'get', matchPath: '/Foo', action: 'block' }, // 小写方法 + 大小写不敏感路径
  { id: 'h09', matchMethod: 'TRACE', matchPath: '/trace', action: 'block' }, // 非常规方法
  { id: 'h10', matchMethod: 'DELETE,PUT', matchPath: '/res/*', action: 'drop' },
  { id: 'h11', matchMethod: '*', matchPath: 'a?c', action: 'block' },
  { id: 'h12', matchMethod: '*', matchPath: '*/health', action: 'mock', mockStatus: 200, mockBody: 'ok' },
  { id: 'h13', matchMethod: '*', matchPath: '/中文/*', action: 'block' },
  { id: 'h14', matchMethod: '*', matchPath: 'api', action: 'block' }, // 精确，不带斜杠
  { id: 'h15', matchMethod: '*', matchPath: '/static/**', action: 'pass' }, // 连续通配
  { id: 'h16', matchMethod: '*', matchPath: '*.json', action: 'drop' },
  { id: 'h17', matchMethod: 'HEAD', matchPath: '*', action: 'pass' },
  { id: 'h18', matchMethod: '*', matchPath: '/a/b/c', action: 'block' },
  { id: 'h19', matchMethod: '*', matchPath: '*/admin*', action: 'block' },
  { id: 'h20', matchMethod: '*', matchPath: 'v2/*', action: 'mock', mockStatus: 202, mockBody: 'v2' },
  // 非引擎动作：应映射为 pass，且不改变其它规则的动作优先级
  { id: 'h21', matchMethod: '*', matchPath: '/api/*', action: 'redirect' },
  { id: 'h22', matchMethod: '*', matchPath: '/api/*', action: 'rewrite' },
  // 停用的规则不参与
  { id: 'h23', matchMethod: '*', matchPath: '*', action: 'drop', enabled: false },
];

const HAND_PATHS = [
  '/', '', '//', '/api', '/api/', '/api/v1', '/API/V1', '/api/v1/users/42',
  '/foo', '/Foo', '/a/b.js', '/static/app.js', '/static/app.css',
  '/abc', '/abbc', '/a/b/c', '/a/b/c/d', '/v1/health', '/v2/health',
  '/中文/页面', '/中文', '/trace', '/res/1', '/x/admin/y', '/admin', '/data.json',
  '//api//v1//', '/very/long/path/that/keeps/going/and/going/index.json',
];

const HAND_METHODS = ['GET', 'get', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE'];

/* ---------------- 随机用例：覆盖组合爆炸 ---------------- */
const SEGMENTS = ['api', 'v1', 'v2', 'users', 'admin', 'static', 'assets', 'health', 'a', 'b', 'Foo', '中文'];
const PATTERN_SHAPES = [
  (s) => `${s}`,
  (s) => `/${s}`,
  (s) => `${s}/*`,
  (s) => `/${s}/*`,
  (s) => `*${s}*`,
  (s) => `/${s}/?`,
  (s) => `/*/${s}`,
  (s) => `${s}/*/${s}`,
];
const ACTIONS = ['pass', 'block', 'drop', 'mock', 'redirect', 'rewrite', 'allow', 'passthrough'];
const METHOD_SHAPES = ['*', '', 'GET', 'POST', 'GET,POST', 'PUT,DELETE', 'PATCH', 'HEAD,OPTIONS', 'get'];

const randomRules = [];
for (let i = 0; i < 220; i += 1) {
  const a = pick(SEGMENTS);
  const b = pick(SEGMENTS);
  const shape = pick(PATTERN_SHAPES);
  const path = shape(a).replace('$b', b);
  randomRules.push({
    id: `r${String(i).padStart(3, '0')}`,
    matchMethod: pick(METHOD_SHAPES),
    matchPath: path,
    action: pick(ACTIONS),
    mockStatus: 200 + Math.floor(rnd() * 4),
    mockBody: `body-${i}`,
  });
}

function randomPath() {
  const n = 1 + Math.floor(rnd() * 4);
  const parts = [];
  for (let i = 0; i < n; i += 1) parts.push(pick(SEGMENTS));
  let p = `/${parts.join('/')}`;
  const dice = rnd();
  if (dice < 0.12) p = `${p}/`;
  else if (dice < 0.2) p = p.toUpperCase();
  else if (dice < 0.28) p = `/${parts.join('//')}`;
  else if (dice < 0.34) p = `${p}.json`;
  else if (dice < 0.4) p = '';
  else if (dice < 0.46) p = '/';
  return p;
}

/* ---------------- 期望结果：对齐 engine 的动作优先级 ---------------- */
function decide(matched) {
  // 对齐 engine Picker 与 TS proxy.middleware 的优先级：drop > redirect > deny > mock。
  if (matched.some((r) => r.action === 'drop')) return { decision: 'drop', mockStatus: null };
  if (matched.some((r) => typeof r.action === 'object' && r.action.redirect)) {
    return { decision: 'redirect', mockStatus: null };
  }
  if (matched.some((r) => r.action === 'deny')) return { decision: 'deny', mockStatus: null };
  const mock = matched.find((r) => typeof r.action === 'object' && r.action.mock);
  if (mock) return { decision: 'mock', mockStatus: mock.action.mock.status };
  return { decision: 'pass', mockStatus: null };
}

function buildCase(method, path, engineRules) {
  // 注意：engine 载荷是 snake_case，TS 匹配器读 camelCase——这里做一次字段映射，
  // 保证「同一份规则、同一套 TS 判定逻辑」，否则测出来的是空规则。
  const matched = engineRules.filter((r) =>
    isRuleMatch(
      { enabled: r.enabled, matchMethod: r.match_method, matchPath: r.match_path },
      method,
      path,
    ),
  );
  const { decision, mockStatus } = decide(matched);
  return {
    method,
    path,
    expect: { matched: matched.map((r) => r.id), decision, mockStatus },
  };
}

const handEngine = HAND_RULES.flatMap((r) => toEngineRules(r));
const randomEngine = randomRules.flatMap((r) => toEngineRules(r));
const engineRules = [...handEngine, ...randomEngine];

const cases = [];
for (const path of HAND_PATHS) {
  for (const method of HAND_METHODS) {
    cases.push(buildCase(method, path, engineRules));
  }
}
for (let i = 0; i < 320; i += 1) {
  cases.push(buildCase(pick(HAND_METHODS), randomPath(), engineRules));
}

const fixture = {
  note: '由 scripts/gen-rule-parity.mjs 生成，勿手改；TS 实现是语义基准',
  rules: engineRules,
  cases,
};

const out = resolve(root, 'packages/engine/tests/fixtures/rule_parity.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);

const counts = cases.reduce((acc, c) => {
  acc[c.expect.decision] = (acc[c.expect.decision] ?? 0) + 1;
  return acc;
}, {});
console.log(`[parity] rules=${engineRules.length} cases=${cases.length}`);
console.log('[parity] 期望分布:', JSON.stringify(counts));
console.log(`[parity] 写入 ${out}`);
