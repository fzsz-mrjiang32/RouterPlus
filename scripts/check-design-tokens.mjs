#!/usr/bin/env node
/**
 * 设计令牌守卫 —— 防止"字体/按钮/输入框/间距大小不统一"问题再次出现。
 *
 * 背景（v2.0.0-a14）：项目已有完整令牌体系（style.css 的 --text-* / --ctl-* / --sp-*），
 * 但各 view 里仍不断新增裸 px（如 font-size: 11.5px、height: 36px、padding: 9px），
 * 每次改 UI 都要重新抄数字，导致同屏出现五档字号、三种按钮高度。
 *
 * 机制：基线 + 增量检查
 * - `node scripts/check-design-tokens.mjs --baseline`：把当前违规快照写入
 *   scripts/design-token-baseline.json（一次性，记录历史债务）。
 * - `node scripts/check-design-tokens.mjs`：扫描当前源码，只报告**相对基线新增**的违规，
 *   新增违规 → exit 1。这样历史债务不会淹没信号，新代码必须守规矩。
 *
 * 检查项（可在 RULES 里扩展）：
 * - font-size: <裸px>       → 必须用 var(--text-*) 或 var(--ctl-font*)
 * - height/min-height: 控件裸px → 必须用 var(--ctl-h*)（图标/图表尺寸不算控件，白名单豁免）
 *
 * 用法：pnpm lint:tokens（可选接入 CI：git diff 触发）。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const WEB_SRC = join(ROOT, 'packages/web/src');
const BASELINE_FILE = join(ROOT, 'scripts/design-token-baseline.json');

// 只扫描这些目录（用户可编辑的 UI 源码）
const SCAN_DIRS = ['views', 'components', 'styles'];
const EXT = /\.(vue|css)$/;

// 字体：除令牌变量/白名单外的裸 px 都算违规
const FONT_RE = /font-size:\s*([0-9.]+)px\b/g;
// 允许的裸字号：正文 14（body 基准）、0（隐藏）；令牌文件 style.css 自身豁免
const FONT_ALLOW = new Set(['14', '0']);

// 控件高度：这些选择器里出现裸 px 高度算违规（图标/布局豁免由选择器名判断）
const HEIGHT_RE = /(?:^|[;{]\s*)(min-height|height):\s*([0-9.]+)px\b/g;
const HEIGHT_SELECTOR_HINT = /btn|button|input|select|field|control|el-/i;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}

function scanFile(file) {
  const src = readFileSync(file, 'utf8');
  const violations = [];
  const isTokenFile = file.endsWith('/style.css') || file.endsWith('/dark.css') || file.endsWith('/element-overrides.css');

  // 逐行扫描，便于给出行号和选择器上下文
  const lines = src.split('\n');
  let currentSelector = '';
  lines.forEach((line, idx) => {
    const sel = line.match(/^\s*([.#a-zA-Z][^{]*)\{/);
    if (sel) currentSelector = sel[1].trim();

    if (!isTokenFile) {
      for (const m of line.matchAll(FONT_RE)) {
        if (!FONT_ALLOW.has(m[1])) {
          // 用「文件 + 选择器 + 值」做 key，不含行号 —— 行号会随上方改动漂移，导致误报
          violations.push(`${relative(ROOT, file)}|${currentSelector || '?'} | font-size:${m[1]}px`);
        }
      }
      // 控件高度：只在选择器名暗示控件时报，避免误报图表/布局高度
      if (HEIGHT_SELECTOR_HINT.test(currentSelector)) {
        for (const m of line.matchAll(HEIGHT_RE)) {
          // 允许 0、100%、auto 已由正则排除；白名单 1/2/3/4/5/6/8px 多为内部装饰线
          if (!['1', '2', '3', '4', '5', '6', '8'].includes(m[2])) {
            violations.push(`${relative(ROOT, file)}|${currentSelector} | ${m[1]}:${m[2]}px`);
          }
        }
      }
    }
  });
  return violations;
}

function allViolations() {
  const files = [];
  for (const d of SCAN_DIRS) {
    const dir = join(WEB_SRC, d);
    if (existsSync(dir)) files.push(...walk(dir));
  }
  return files.flatMap(scanFile).sort();
}

const args = process.argv.slice(2);
if (args.includes('--baseline')) {
  const list = allViolations();
  writeFileSync(BASELINE_FILE, JSON.stringify(list, null, 2) + '\n');
  console.log(`[design-tokens] 基线已写入 ${relative(ROOT, BASELINE_FILE)}（${list.length} 条历史违规已记录）`);
  process.exit(0);
}

const baseline = existsSync(BASELINE_FILE)
  ? new Set(JSON.parse(readFileSync(BASELINE_FILE, 'utf8')))
  : new Set();
const current = allViolations();
const added = current.filter((v) => !baseline.has(v));
const fixed = [...baseline].filter((v) => !current.includes(v));

if (!existsSync(BASELINE_FILE)) {
  console.warn('[design-tokens] 尚无基线，先运行: node scripts/check-design-tokens.mjs --baseline');
}

console.log(`[design-tokens] 扫描完成：当前 ${current.length} 条，基线 ${baseline.size} 条，新增 ${added.length} 条，已修复 ${fixed.length} 条`);
if (added.length) {
  console.error('\n[design-tokens] ✗ 检测到新增硬编码样式，请改用设计令牌：');
  for (const v of added) console.error('  + ' + v);
  console.error('\n修复指引：');
  console.error('  font-size → var(--text-2xs|xs|sm|md|lg|xl|2xl) 或 var(--ctl-font|ctl-font-sm)');
  console.error('  控件高度 → var(--ctl-h|ctl-h-sm|ctl-h-lg)');
  console.error('  内边距   → var(--sp-1..7) / var(--pad-card|pad-card-sm) / var(--ctl-inset-x)');
  process.exit(1);
}
console.log('[design-tokens] ✓ 无新增违规');
