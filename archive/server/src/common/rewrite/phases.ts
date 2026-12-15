/**
 * 改写阶段与模式判定（单一事实来源）。
 *
 * 历史 bug：代理层用「条件已过」的 requestRules 当 rewrite 候选集，
 * 导致条件里引用 status/body 的 rewrite 规则在请求期就被踢掉，响应期再也捞不回来。
 * 现在把「地址/方法命中」与「条件判定」解耦：候选集只看地址方法，条件按阶段分别判定。
 */
import type { RewriteMode, RewriteStep } from './types';

/** 一条规则实际启用哪些能力。LEGACY 兼容存量（跑全部），HEADERS/STEPS 是真新增的收窄选项。 */
export interface RewriteCapabilities {
  legacyFields: boolean; // rewritePatch / rewriteJsonPatch / rewriteReqBody
  headers: boolean; // rewriteReqHeaders / rewriteResHeaders
  steps: boolean; // rewriteSteps（含 script）
}

export function capabilitiesOf(mode: string | null | undefined): RewriteCapabilities {
  switch (String(mode ?? '').toUpperCase()) {
    case 'HEADERS':
      return { legacyFields: false, headers: true, steps: false };
    case 'STEPS':
      return { legacyFields: false, headers: false, steps: true };
    // AUTO 与 LEGACY 都跑全部：LEGACY 是存量默认值，收窄它会让升级后的老规则突然失效，
    // 与「改写必须生效」的目标冲突。新增规则默认用 AUTO，语义=按字段非空自动跑。
    case 'LEGACY':
    case 'AUTO':
    default:
      return { legacyFields: true, headers: true, steps: true };
  }
}

/** 请求阶段跑：请求头步骤、setVar、delay、script(phase=req) */
export function isRequestStep(step: RewriteStep): boolean {
  if (step.op === 'script') return step.phase === 'req';
  if (step.op === 'setVar' || step.op === 'delay') return true;
  return 'dir' in step && step.dir === 'req';
}

/** 响应阶段跑：响应头步骤、jsonPath、script(phase=res) */
export function isResponseStep(step: RewriteStep): boolean {
  if (step.op === 'script') return step.phase === 'res';
  if (step.op === 'jsonPath') return true;
  return 'dir' in step && step.dir === 'res';
}

const TEXTUAL_TYPES = [
  'json',
  'xml',
  'javascript',
  'ecmascript',
  'css',
  'text/',
  'x-www-form-urlencoded',
  'svg+xml',
];

/**
 * 体改写是否可做。头改写永远可做（与 content-type 无关）；
 * 体改写只要求文本类 content-type，二进制跳过。
 * 空 content-type 按文本处理（很多上游不带 type 但确实返回文本）。
 */
export function canRewriteBody(contentType: string | null | undefined): boolean {
  const ct = String(contentType ?? '').toLowerCase();
  if (!ct) return true;
  return TEXTUAL_TYPES.some((t) => ct.includes(t));
}

/** 是否需要 JSON 解析（jsonPatch / rewritePatch / jsonPath 的语义前提） */
export function isJsonContentType(contentType: string | null | undefined): boolean {
  return String(contentType ?? '').toLowerCase().includes('json');
}

export function normalizeRewriteMode(raw: string | null | undefined): RewriteMode {
  const mode = String(raw ?? '').toUpperCase();
  if (mode === 'LEGACY' || mode === 'HEADERS' || mode === 'STEPS') return mode as RewriteMode;
  return 'AUTO';
}
