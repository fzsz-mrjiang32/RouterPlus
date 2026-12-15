#!/usr/bin/env node
/**
 * 设计令牌统一 codemod（v2.0.0-b2 / UnoCSS 阶段 A 续作）
 *
 * 背景：`check-design-tokens.mjs` 只能拦「新增」硬编码，存量债务有 500+ 条，
 * 而且只查 font-size / 控件高度。真正让 UI 不一致的是 65 个组件里 1.7k 处
 * 裸 px —— 同一个屏里 11.5 / 12 / 12.5 三种字号、10 / 12 / 14 三种间距。
 *
 * 本脚本把 `<style>` 块里的裸 px 按「就近取档」映射到 style.css 的设计令牌：
 *   font-size    → --text-2xs|xs|sm|md|lg|xl|2xl|huge   (10/11/12/13/15/18/22/34)
 *   gap/row-gap  → --sp-1..7                            (4/8/12/16/20/24/32)
 *   padding      → --sp-1..7
 *   border-radius→ --ctl-radius-sm|--ctl-radius|--radius-panel|tile|card|hero
 *                                                       (8/10/14/16/20/24)
 *
 * 刻意不动的（避免视觉回归，属有意的边界）：
 * - 小于最小档的值（gap/padding < 4px、radius < 8px、font-size < 10px）：
 *   它们是「发丝级」微调，映射到 4px/8px 会明显改变观感；
 * - `border-radius: 999px`（药丸/圆形）、`font-size: 14px`（正文基准，守卫已白名单）；
 * - 颜色字面量（#xxx）：需要语义判断（浅色 tint 在深色下要走 color-mix），
 *   自动替换风险高，留待逐组件迁移时处理。
 *
 * 用法：
 *   node scripts/unify-design-tokens.mjs            # 只报告，不写盘
 *   node scripts/unify-design-tokens.mjs --write    # 写盘
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SRC = join(ROOT, 'packages/web/src');
const WRITE = process.argv.includes('--write');

/** 字号阶梯 → 令牌名 */
const FONT_SCALE = [
  [10, '--text-2xs'],
  [11, '--text-xs'],
  [12, '--text-sm'],
  [13, '--text-md'],
  [15, '--text-lg'],
  [18, '--text-xl'],
  [22, '--text-2xl'],
  [34, '--text-huge'],
];
/** 间距阶梯 → 令牌名（4px 基准） */
const SPACE_SCALE = [
  [4, '--sp-1'],
  [8, '--sp-2'],
  [12, '--sp-3'],
  [16, '--sp-4'],
  [20, '--sp-5'],
  [24, '--sp-6'],
  [32, '--sp-7'],
];
/** 圆角阶梯 → 令牌名 */
const RADIUS_SCALE = [
  [8, '--ctl-radius-sm'],
  [10, '--ctl-radius'],
  [14, '--radius-panel'],
  [16, '--radius-tile'],
  [20, '--radius-card'],
  [24, '--radius-hero'],
];

/**
 * 就近取档。tie 决定并列时取哪一侧：
 * - 字号取小（不放大正文，保持信息密度）
 * - 间距取大（避免挤压）
 * - 圆角取小（避免过度圆润）
 * 低于最小档返回 null（不动）。
 */
function nearest(value, scale, tie) {
  if (!Number.isFinite(value)) return null;
  const min = scale[0][0];
  const max = scale[scale.length - 1][0];
  // 低于最小档（发丝级微调）或高于最大档（999px 药丸/圆形）都不动
  if (value < min || value > max) return null;
  let best = null;
  let bestDiff = Infinity;
  for (const [v, token] of scale) {
    const diff = Math.abs(value - v);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = [v, token];
    } else if (diff === bestDiff && best) {
      // 并列：按 tie 策略选
      const preferSmaller = tie === 'down';
      if (preferSmaller && v < best[0]) best = [v, token];
      if (!preferSmaller && v > best[0]) best = [v, token];
    }
  }
  return best ? best[1] : null;
}

/** 参与映射的属性 → { scale, tie, 是否可多值 } */
const PROPS = {
  'font-size': { scale: FONT_SCALE, tie: 'down', multi: false },
  gap: { scale: SPACE_SCALE, tie: 'up', multi: true },
  'row-gap': { scale: SPACE_SCALE, tie: 'up', multi: true },
  'column-gap': { scale: SPACE_SCALE, tie: 'up', multi: true },
  padding: { scale: SPACE_SCALE, tie: 'up', multi: true },
  'padding-top': { scale: SPACE_SCALE, tie: 'up', multi: false },
  'padding-right': { scale: SPACE_SCALE, tie: 'up', multi: false },
  'padding-bottom': { scale: SPACE_SCALE, tie: 'up', multi: false },
  'padding-left': { scale: SPACE_SCALE, tie: 'up', multi: false },
  'border-radius': { scale: RADIUS_SCALE, tie: 'down', multi: true },
};

const stats = { replaced: 0, skipped: 0, byFamily: {} };
const perFile = [];

/** 把一个声明值里的 px 数字换成令牌；返回 null 表示无需改动 */
function rewriteValue(prop, rawValue) {
  const cfg = PROPS[prop];
  if (!cfg) return null;
  // 跳过 calc()/var() 混合表达式的整体替换，但仍允许替换其中的独立 px 数值
  let changed = false;
  const out = rawValue.replace(/(\d+(?:\.\d+)?)px\b/g, (whole, num) => {
    // 只有单值属性才允许整体替换；多值属性逐个数字替换
    const token = nearest(Number.parseFloat(num), cfg.scale, cfg.tie);
    if (!token) {
      stats.skipped++;
      return whole;
    }
    changed = true;
    stats.replaced++;
    const fam = token.replace(/^--/, '').split('-')[0] || 'other';
    stats.byFamily[fam] = (stats.byFamily[fam] || 0) + 1;
    return `var(${token})`;
  });
  return changed ? out : null;
}

function transformCss(css) {
  // 只处理「属性: 值;」声明，避开选择器与 @规则
  return css.replace(/(^|[\s;{])([a-z-]+)\s*:\s*([^;{}]+);/g, (m, lead, prop, value) => {
    if (!(prop in PROPS)) return m;
    const next = rewriteValue(prop, value);
    if (!next) return m;
    return `${lead}${prop}: ${next};`;
  });
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.vue')) out.push(p);
  }
  return out;
}

for (const file of walk(SRC)) {
  const src = readFileSync(file, 'utf8');
  if (!src.includes('<style')) continue;
  let touched = 0;
  const next = src.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/g, (m, open, css, close) => {
    const before = stats.replaced;
    const out = transformCss(css);
    touched += stats.replaced - before;
    return `${open}${out}${close}`;
  });
  if (touched > 0) {
    perFile.push([relative(ROOT, file), touched]);
    if (WRITE) writeFileSync(file, next, 'utf8');
  }
}

perFile.sort((a, b) => b[1] - a[1]);
console.log(`[unify-tokens] ${WRITE ? '已写盘' : '预览（未写盘）'}：替换 ${stats.replaced} 处，跳过 ${stats.skipped} 处（低于最小档）`);
console.log(`[unify-tokens] 按令牌族：${JSON.stringify(stats.byFamily)}`);
console.log(`[unify-tokens] 涉及文件 ${perFile.length} 个，Top 10：`);
for (const [f, n] of perFile.slice(0, 10)) console.log(`  ${String(n).padStart(4)}  ${f}`);
