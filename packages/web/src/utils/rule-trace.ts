/**
 * 规则命中轨迹（前端侧解析）。
 *
 * 后端在 TrafficLog.matchedRules 里存的是 JSON 字符串：
 *   [{ id, name, action, priority, status, reason }]
 * status: applied=已执行 / not_applied=匹配但未执行 / skipped=被早退动作短路
 *
 * 老版本记录没有这个字段（null），此时前端回落到 matchedRuleId/matchedRuleName，
 * 只显示「已匹配」，不编造执行状态。
 */

export type RuleTraceStatus = 'applied' | 'not_applied' | 'skipped';

export interface RuleTraceEntry {
  id: string;
  name: string;
  action: string;
  priority: number;
  status: RuleTraceStatus;
  reason?: string;
}

/** 解析失败一律返回空数组：脏数据不能把流量页搞崩 */
export function parseRuleTrace(raw: string | null | undefined): RuleTraceEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is RuleTraceEntry => {
      if (!x || typeof x !== 'object') return false;
      const e = x as Record<string, unknown>;
      return (
        typeof e.id === 'string' &&
        typeof e.name === 'string' &&
        typeof e.action === 'string' &&
        typeof e.priority === 'number' &&
        (e.status === 'applied' || e.status === 'not_applied' || e.status === 'skipped')
      );
    });
  } catch {
    return [];
  }
}

/** 是否真的执行了某条规则 */
export function hasAppliedRule(entries: RuleTraceEntry[]): boolean {
  return entries.some((e) => e.status === 'applied');
}

/** 状态 → 样式后缀（applied/not_applied/skipped → ok/warn/idle） */
export function traceTone(status: RuleTraceStatus): 'ok' | 'warn' | 'idle' {
  if (status === 'applied') return 'ok';
  if (status === 'skipped') return 'idle';
  return 'warn';
}
