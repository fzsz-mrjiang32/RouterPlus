/**
 * 规则命中轨迹。
 *
 * 背景：老实现把 `matchedRuleId` 直接写成「地址匹配到的第一条规则」，
 * 与「实际执行了哪条规则」无关。于是一条 `matchPath: *` 的 WAF 规则
 * 只要优先级排在前面，流量面板上永远显示「已匹配」——哪怕它一个字节都没改。
 *
 * 现在把两件事拆开：
 *   - matchedRuleId  = 真正执行了动作的那条规则（没有则 null）
 *   - matchedRules   = 地址匹配到的**全部**规则，每条带执行状态与原因
 *
 * 状态三态：
 *   applied     实际执行了（改写了响应 / 拦截了请求 / 返回了 mock）
 *   not_applied 地址匹配但没执行（条件不满足、动作被更高优先级覆盖等）
 *   skipped     本来要执行，但被前面的早退动作短路了
 */

export type RuleTraceStatus = 'applied' | 'not_applied' | 'skipped';

export interface RuleTraceEntry {
  /** 规则 id */
  id: string;
  /** 规则名（列表里直接展示，避免前端再查一次） */
  name: string;
  /** 动作：mock / rewrite / block / redirect / drop / passthrough */
  action: string;
  /** 优先级，越小越先 */
  priority: number;
  status: RuleTraceStatus;
  /** 未执行的原因（status !== 'applied' 时给） */
  reason?: string;
}

/** 参与轨迹计算的最小规则形状（避免依赖 Prisma 类型，便于单测） */
export interface TraceableRule {
  id: string;
  name: string;
  action: string;
  priority: number;
}

export interface BuildTraceInput {
  /** 方法 + 路径匹配到的全部规则，已按 priority 升序 */
  matched: TraceableRule[];
  /** 请求期条件也通过的规则 id；不在集合里 = 条件未满足 */
  requestPassed: ReadonlySet<string>;
  /** 真正执行了动作的规则 id（同一动作类型只可能有一条生效） */
  appliedIds: ReadonlySet<string>;
  /**
   * 早退动作：一旦某条规则早退（drop/redirect/block/mock），
   * 后面的规则即使条件通过也不会执行。传 null 表示没有早退。
   */
  shortCircuitBy: { id: string; action: string } | null;
  /** 请求期条件未满足的规则，附带更精确的原因（可选） */
  conditionFailures?: ReadonlyMap<string, string>;
}

/** 动作的中文标签，给 reason 拼句子用 */
const ACTION_LABEL: Record<string, string> = {
  mock: 'mock',
  rewrite: '改写',
  block: '拦截',
  redirect: '跳转',
  drop: '断连',
  passthrough: '透传',
};

export function actionLabel(action: string): string {
  return ACTION_LABEL[action] ?? action;
}

/**
 * 生成命中轨迹。
 *
 * 纯函数：输入是「匹配结果 + 条件结果 + 实际执行结果」，输出是可直接落库的数组。
 * 顺序保持 priority 升序，与规则页的排序一致，用户扫一眼就能对上。
 */
export function buildRuleTrace(input: BuildTraceInput): RuleTraceEntry[] {
  const { matched, requestPassed, appliedIds, shortCircuitBy, conditionFailures } = input;

  return matched.map((rule) => {
    const base = {
      id: rule.id,
      name: rule.name,
      action: rule.action,
      priority: rule.priority,
    };

    if (appliedIds.has(rule.id)) {
      return { ...base, status: 'applied' as const };
    }

    if (!requestPassed.has(rule.id)) {
      return {
        ...base,
        status: 'not_applied' as const,
        reason: conditionFailures?.get(rule.id) ?? '条件未满足',
      };
    }

    // 条件通过但没执行：要么被早退动作短路，要么同动作类型里有更高优先级的规则胜出
    if (shortCircuitBy && shortCircuitBy.id !== rule.id) {
      return {
        ...base,
        status: 'skipped' as const,
        reason: `被「${shortCircuitBy.action}」动作提前结束（${shortCircuitBy.id.slice(0, 6)}…）`,
      };
    }

    return {
      ...base,
      status: 'not_applied' as const,
      reason: '同类型动作已有更高优先级规则生效',
    };
  });
}

/** 落库用的紧凑格式：只存必要字段，省 SQLite 体积 */
export function serializeTrace(entries: RuleTraceEntry[]): string {
  return JSON.stringify(entries);
}

/** 解析落库的轨迹；格式异常一律返回空数组，不让脏数据打断流量页 */
export function parseTrace(raw: string | null | undefined): RuleTraceEntry[] {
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

/** 概览用的一句话：3 条匹配 / 1 条执行 */
export function summarizeTrace(entries: RuleTraceEntry[]): { total: number; applied: number } {
  return {
    total: entries.length,
    applied: entries.filter((e) => e.status === 'applied').length,
  };
}
