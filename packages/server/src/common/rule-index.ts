/**
 * v2.0.0-a3：规则匹配索引——「非通配走 O(1) 查找，通配才走正则」。
 *
 * 背景：旧实现 matchAll() 对每条规则都调 isRuleMatch()（含正则 .test()）。
 * 100 条规则 × 1000rps = 每秒 10 万次正则匹配，即使正则已缓存，`.test()` 本身
 * 仍有可观开销。而线上绝大多数规则是**精确路径**（/api/users）或固定方法，
 * 完全不需要正则——用归一化路径做 Map 精确命中即可 O(1)。
 *
 * 设计：
 *   - 编译期（规则缓存刷新时）把规则分到 exact（无 * / ?）与 glob（含通配）两组；
 *   - exact 组按归一化路径建 Map<string, CompiledRule[]>（同一路径多规则按原顺序）；
 *   - 匹配时：normalizePath(请求) → exactMap.get(path) 直接取候选 + 遍历 glob 组；
 *   - exact 候选用字符串相等判定（不再跑正则），glob 候选才 .test()。
 *   - 精确路径的 O(1) 优于二分（O(log n)）：无需排序、无比较开销，故非通配用 Map 而非二分。
 *
 * 语义与 isRuleMatch 完全一致（方法解析、空模式=根路径、enabled=false 跳过），
 * 由 rule-index.spec.ts 逐条对照钉住，确保优化不改变行为。
 */
import { parseMethods } from './rule-scope';
import { globToRegExp, normalizePath, normalizeRulePattern } from './path';

export interface IndexableRule {
  enabled?: boolean;
  matchMethod?: string | null;
  matchPath: string;
}

interface CompiledRule<T extends IndexableRule> {
  rule: T;
  /** 原始顺序，保证 matchAll 结果与 rules.filter 顺序一致（调用方依赖优先级排序） */
  order: number;
  /** 方法集合；空数组或含 '*' 表示通配所有方法 */
  methods: string[];
  methodAny: boolean;
  /** 精确路径（已归一化）；glob 规则为 null */
  exact: string | null;
  /** glob 编译正则（仅 glob 规则） */
  regex: RegExp | null;
}

/** 一条规则是否含通配符（* 或 ?） */
function hasWildcard(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

/**
 * 构建规则匹配索引。调用方应在规则缓存刷新（低频）时调用一次，而非每请求调用。
 * 返回的 index 不可变（内部 Map/数组构建后不再改）。
 */
export function buildRuleIndex<T extends IndexableRule>(rules: readonly T[]): RuleIndex<T> {
  const exactMap = new Map<string, Array<CompiledRule<T>>>();
  const globs: Array<CompiledRule<T>> = [];

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule.enabled === false) continue;
    const methods = parseMethods(rule.matchMethod);
    const methodAny = methods.length === 0 || methods.includes('*');
    const rawPattern = String(rule.matchPath ?? '').trim();
    // 与 isRuleMatch 同口径：空模式 = 根路径 ''
    const pattern = normalizeRulePattern(rawPattern || '/');
    const compiled: CompiledRule<T> = hasWildcard(pattern)
      ? { rule, order: i, methods, methodAny, exact: null, regex: globToRegExp(pattern) }
      : { rule, order: i, methods, methodAny, exact: pattern, regex: null };
    if (compiled.exact !== null) {
      const bucket = exactMap.get(compiled.exact);
      if (bucket) bucket.push(compiled);
      else exactMap.set(compiled.exact, [compiled]);
    } else {
      globs.push(compiled);
    }
  }
  return new RuleIndex(exactMap, globs);
}

function methodMatches(c: CompiledRule<IndexableRule>, upperMethod: string): boolean {
  return c.methodAny || c.methods.includes(upperMethod);
}

export class RuleIndex<T extends IndexableRule> {
  constructor(
    private readonly exactMap: Map<string, Array<CompiledRule<T>>>,
    private readonly globs: ReadonlyArray<CompiledRule<T>>,
  ) {}

  /** 返回所有命中的规则（保持输入顺序：先精确桶按序，再 glob 按序；与 filter 顺序一致由调用方按需重排） */
  matchAll(method: string, rawPath: unknown): T[] {
    const upper = String(method ?? '').toUpperCase();
    const path = normalizePath(rawPath);
    const out: T[] = [];

    const bucket = this.exactMap.get(path);
    if (bucket) {
      for (const c of bucket) {
        if (methodMatches(c, upper)) out.push(c.rule);
      }
    }
    for (const c of this.globs) {
      if (!methodMatches(c, upper)) continue;
      if (c.regex?.test(path)) out.push(c.rule);
    }
    // 恢复原始顺序（优先级由调用方在传入 rules 时已排好）
    if (bucket && this.globs.length > 0) {
      const orderOf = new Map<T, number>();
      for (const c of bucket) orderOf.set(c.rule, c.order);
      for (const c of this.globs) orderOf.set(c.rule, c.order);
      out.sort((a, b) => (orderOf.get(a) ?? 0) - (orderOf.get(b) ?? 0));
    }
    return out;
  }

  /** 第一条命中（保持与 matchAll[0] 同语义，但短路更快） */
  match(method: string, rawPath: unknown): T | null {
    const upper = String(method ?? '').toUpperCase();
    const path = normalizePath(rawPath);
    const bucket = this.exactMap.get(path);
    let best: CompiledRule<T> | null = null;
    if (bucket) {
      for (const c of bucket) {
        if (methodMatches(c, upper) && (best === null || c.order < best.order)) best = c;
      }
    }
    for (const c of this.globs) {
      if (methodMatches(c, upper) && c.regex?.test(path) && (best === null || c.order < best.order)) best = c;
    }
    return best?.rule ?? null;
  }

  /** 索引规模（诊断/测试用） */
  get stats(): { exactPaths: number; globs: number } {
    return { exactPaths: this.exactMap.size, globs: this.globs.length };
  }
}
