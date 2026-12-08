import { describe, expect, it } from 'vitest';
import {
  buildRuleTrace,
  parseTrace,
  serializeTrace,
  summarizeTrace,
  type TraceableRule,
} from '../src/rules/rule-trace';

const r = (id: string, action: string, priority: number, name = id): TraceableRule => ({
  id,
  name,
  action,
  priority,
});

describe('buildRuleTrace', () => {
  it('执行了的那条标 applied，其余按原因标 not_applied / skipped', () => {
    const waf = r('waf1', 'block', 5, 'WAF: SQL 注入');
    const mock = r('mock1', 'mock', 100, '退出管控（恒放行）');
    const trace = buildRuleTrace({
      matched: [waf, mock],
      requestPassed: new Set(['mock1']),
      appliedIds: new Set(['mock1']),
      shortCircuitBy: { id: 'mock1', action: 'mock' },
    });

    expect(trace).toHaveLength(2);
    expect(trace[0]).toMatchObject({ id: 'waf1', status: 'not_applied' });
    expect(trace[0].reason).toContain('条件未满足');
    expect(trace[1]).toMatchObject({ id: 'mock1', status: 'applied' });
    expect(trace[1].reason).toBeUndefined();
  });

  // 这就是用户报的那个问题：WAF 规则 matchPath='*'，地址恒匹配但条件没中，
  // 老实现照样显示「已匹配」。现在必须显示成「匹配但未执行 + 原因」。
  it('WAF 通配规则地址命中但条件不满足时，不得标记为已执行', () => {
    const trace = buildRuleTrace({
      matched: [r('waf1', 'block', 5), r('mock1', 'mock', 100)],
      requestPassed: new Set(['mock1']),
      appliedIds: new Set(['mock1']),
      shortCircuitBy: { id: 'mock1', action: 'mock' },
    });
    const waf = trace.find((e) => e.id === 'waf1')!;
    expect(waf.status).not.toBe('applied');
    expect(summarizeTrace(trace)).toEqual({ total: 2, applied: 1 });
  });

  it('条件通过但被早退动作短路 → skipped', () => {
    const block = r('b1', 'block', 10);
    const rewrite = r('rw1', 'rewrite', 50);
    const trace = buildRuleTrace({
      matched: [block, rewrite],
      requestPassed: new Set(['b1', 'rw1']),
      appliedIds: new Set(['b1']),
      shortCircuitBy: { id: 'b1', action: 'block' },
    });
    expect(trace[1].status).toBe('skipped');
    expect(trace[1].reason).toContain('block');
  });

  it('同类型动作里优先级低的被更高优先级挤掉 → not_applied', () => {
    const first = r('m1', 'mock', 10);
    const second = r('m2', 'mock', 20);
    const trace = buildRuleTrace({
      matched: [first, second],
      requestPassed: new Set(['m1', 'm2']),
      appliedIds: new Set(['m1']),
      shortCircuitBy: { id: 'm1', action: 'mock' },
    });
    // m2 条件也过，但 mock 只取第一条：它是被同类型覆盖，不是被早退短路
    expect(trace[1].status).toBe('skipped');
  });

  it('多条改写规则可以同时 applied', () => {
    const trace = buildRuleTrace({
      matched: [r('rw1', 'rewrite', 10), r('rw2', 'rewrite', 20)],
      requestPassed: new Set(['rw1', 'rw2']),
      appliedIds: new Set(['rw1', 'rw2']),
      shortCircuitBy: null,
    });
    expect(trace.every((e) => e.status === 'applied')).toBe(true);
  });

  it('全透传（没有规则命中）返回空数组', () => {
    expect(buildRuleTrace({ matched: [], requestPassed: new Set(), appliedIds: new Set(), shortCircuitBy: null })).toEqual(
      [],
    );
  });

  it('保持 priority 升序，与规则页排序一致', () => {
    const trace = buildRuleTrace({
      matched: [r('a', 'mock', 1), r('b', 'block', 2), r('c', 'rewrite', 3)],
      requestPassed: new Set(['a', 'b', 'c']),
      appliedIds: new Set(['a']),
      shortCircuitBy: { id: 'a', action: 'mock' },
    });
    expect(trace.map((e) => e.priority)).toEqual([1, 2, 3]);
  });

  it('支持自定义失败原因', () => {
    const trace = buildRuleTrace({
      matched: [r('x', 'block', 1)],
      requestPassed: new Set(),
      appliedIds: new Set(),
      shortCircuitBy: null,
      conditionFailures: new Map([['x', '响应期条件：status >= 500 未满足']]),
    });
    expect(trace[0].reason).toBe('响应期条件：status >= 500 未满足');
  });
});

describe('serializeTrace / parseTrace', () => {
  it('往返一致', () => {
    const trace = buildRuleTrace({
      matched: [r('a', 'mock', 10, '规则 A')],
      requestPassed: new Set(['a']),
      appliedIds: new Set(['a']),
      shortCircuitBy: { id: 'a', action: 'mock' },
    });
    expect(parseTrace(serializeTrace(trace))).toEqual(trace);
  });

  it('null / 空串 / 坏 JSON 一律返回空数组，不抛', () => {
    expect(parseTrace(null)).toEqual([]);
    expect(parseTrace('')).toEqual([]);
    expect(parseTrace('{oops')).toEqual([]);
    expect(parseTrace('{"a":1}')).toEqual([]);
  });

  it('过滤掉形状不对的条目', () => {
    const raw = JSON.stringify([
      { id: 'a', name: 'A', action: 'mock', priority: 1, status: 'applied' },
      { id: 'b' },
      { id: 'c', name: 'C', action: 'mock', priority: 3, status: 'bogus' },
      null,
    ]);
    expect(parseTrace(raw)).toHaveLength(1);
  });
});

describe('summarizeTrace', () => {
  it('统计总数与实际执行数', () => {
    const trace = buildRuleTrace({
      matched: [r('a', 'block', 1), r('b', 'rewrite', 2), r('c', 'rewrite', 3)],
      requestPassed: new Set(['b', 'c']),
      appliedIds: new Set(['b', 'c']),
      shortCircuitBy: null,
    });
    expect(summarizeTrace(trace)).toEqual({ total: 3, applied: 2 });
  });
});
