import { applyObjectPatch } from '../json-patch';
import { isProtectedHeader } from './header-rewrite';
import { safeRegExp } from './regex-guard';
import { runRewriteScript } from './script-sandbox';
import { resolveTemplate } from './variables';
import type { RewriteContext, RewriteStep, RewriteWorkspace } from './types';

/**
 * 线性改写步骤执行器：无循环、无跳转。
 *
 * 硬约束：
 * - 一次最多执行 20 步，超出部分直接忽略；
 * - 所有 delay 累计上限 5000ms；
 * - 每一步的结果写入 ws，可通过 {{local.*}} 被后续步骤读取；
 * - 任何单步异常都吞掉，不影响其余步骤与转发链路。
 */

const MAX_STEPS = 20;
const MAX_TOTAL_DELAY_MS = 5000;
const FORBIDDEN_VAR_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const delayBuffer = new Int32Array(new SharedArrayBuffer(4));

/** 大小写不敏感定位头名 */
function findKey(headers: Record<string, string>, name: string): string | null {
  const lower = String(name ?? '').toLowerCase();
  if (!lower) return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

/** 同步等待；仅用于 delay 步骤，累计上限由 runRewriteSteps 保证 */
function waitMs(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(delayBuffer, 0, 0, Math.floor(ms));
}

/** 设置头（保护名单不可改） */
function setHeader(ws: RewriteWorkspace, dir: 'req' | 'res', name: string, value: string): void {
  const target = dir === 'req' ? ws.reqHeaders : ws.resHeaders;
  const key = String(name ?? '').toLowerCase();
  if (!key || isProtectedHeader(dir, key) || FORBIDDEN_VAR_NAMES.has(key)) return;
  target[key] = value;
}

/** 删除头（保护名单不可删） */
function removeHeader(ws: RewriteWorkspace, dir: 'req' | 'res', name: string): void {
  const target = dir === 'req' ? ws.reqHeaders : ws.resHeaders;
  const key = findKey(target, name);
  if (!key || isProtectedHeader(dir, key)) return;
  delete target[key];
}

/** 响应体 JSON 点路径覆写 */
function patchBody(ws: RewriteWorkspace, path: string, value: unknown, ctx: RewriteContext): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ws.resBodyBuf);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const resolved = typeof value === 'string' ? resolveTemplate(value, ctx) : value;
  if (applyObjectPatch(parsed, { [path]: resolved })) {
    try {
      ws.resBodyBuf = JSON.stringify(parsed);
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 顺序执行改写步骤。函数签名保持 void，delay 步骤同步等待。
 *
 * @param steps 步骤数组（最多取前 20 个）
 * @param ws    可变工作集；执行后 reqHeaders/resHeaders/resBodyBuf/vars 被原地更新
 * @param ctx   变量上下文；其 vars 会被指向 ws.vars，保证步骤间变量共享
 */
export function runRewriteSteps(
  steps: RewriteStep[] | null | undefined,
  ws: RewriteWorkspace,
  ctx: RewriteContext,
): void {
  if (!Array.isArray(steps) || !ws) return;
  ctx.vars = ws.vars;
  let totalDelay = 0;

  for (const step of steps.slice(0, MAX_STEPS)) {
    try {
      if (!step || typeof step !== 'object') continue;
      switch (step.op) {
        case 'setHeader':
          setHeader(ws, step.dir, step.name, resolveTemplate(step.value, ctx));
          break;
        case 'removeHeader':
          removeHeader(ws, step.dir, step.name);
          break;
        case 'jsonPath':
          patchBody(ws, step.path, step.value, ctx);
          break;
        case 'regex': {
          const dir = step.dir;
          const target = dir === 'req' ? ws.reqHeaders : ws.resHeaders;
          const key = findKey(target, step.target);
          if (!key) break;
          const re = safeRegExp(resolveTemplate(step.pattern, ctx), step.flags ?? '');
          if (!re) break;
          target[key] = target[key].replace(re, resolveTemplate(step.replacement, ctx));
          break;
        }
        case 'setVar': {
          const name = String(step.name ?? '');
          if (!name || FORBIDDEN_VAR_NAMES.has(name.toLowerCase())) break;
          ws.vars[name] = resolveTemplate(step.value, ctx);
          break;
        }
        case 'delay': {
          const ms = Number(step.ms);
          if (!Number.isFinite(ms) || ms <= 0) break;
          const actual = Math.min(Math.floor(ms), MAX_TOTAL_DELAY_MS - totalDelay);
          if (actual <= 0) break;
          totalDelay += actual;
          waitMs(actual);
          break;
        }
        case 'script': {
          // vm 沙箱执行；只跑阶段匹配的脚本（req/res 由调用方过滤，这里再兜底一次）
          runRewriteScript(step.code, ctx, ws);
          break;
        }
        default:
          break;
      }
    } catch {
      /* 单步失败不影响后续 */
    }
  }
}
