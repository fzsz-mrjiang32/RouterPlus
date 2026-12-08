import { globToRegExp, normalizePath, normalizeRulePattern } from './path';
import { parseMethods } from './rule-scope';

export interface MatchableRule {
  enabled?: boolean;
  matchMethod?: string | null;
  matchPath: string;
}

/**
 * 纯函数规则匹配：priority 排序由调用方负责，这里只判断"这条规则是否命中"。
 * 抽成独立模块便于单测（不触碰 Prisma / Nest 运行时）。
 *
 * F10.20 路径匹配修复（口径见架构 §A.16 / §G.12）：
 * 1. pattern 双侧归一化：matchPath 编译前先 normalizePath，与请求路径同口径——
 *    缺陷 1（matchPath='/' 永不命中）/ 缺陷 2（'/api/*' 带斜杠前缀永不命中）根除；
 *    存量正常写法（api/* 不带前导斜杠）归一化后不变，零回归。
 * 2. 空/空白模式 = 根路径（v0.10.1 修正，不再是通配）：
 *    matchPath='' 与 '/' 等价 → ^$ → 精确匹配根路径（请求 / 或空路径）；
 *    matchPath='/*' 归一化为 '*' → 命中所有请求（通配请显式写 /*）。
 * 3. 请求路径经 normalizePath 入参防护：rawPath=null/undefined/非字符串按 '' 处理。
 */
export function isRuleMatch(rule: MatchableRule, method: string, rawPath: unknown): boolean {
  if (rule.enabled === false) return false;

  // 兼容旧单值（GET）与新的逗号多值（GET,POST）；'*' 通配；空值按通配处理
  const methods = parseMethods(rule.matchMethod);
  const upper = String(method ?? '').toUpperCase();
  const methodOk = methods.length === 0 || methods.includes('*') || methods.includes(upper);
  if (!methodOk) return false;

  try {
    const rawPattern = typeof rule.matchPath === 'string' ? rule.matchPath.trim() : '';
    // v0.10.1 路径语义修正：空路径不再当通配。
    // 旧前端保存前剥掉前导斜杠，用户输入 "/" 会落库成 ""，被这里当成"匹配所有请求"，
    // 于是根目录规则变成全局拦截。现在空值一律按根路径处理（通配请写 /*）。
    const pattern = normalizeRulePattern(rawPattern || '/');
    return globToRegExp(pattern).test(normalizePath(rawPath));
  } catch {
    return false;
  }
}
