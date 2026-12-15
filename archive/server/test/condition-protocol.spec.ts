import { describe, expect, it } from 'vitest';
import { isAllowedField, validateCondition, parseCondition, evalCondition, type CondSubject } from '../src/common/rewrite/conditions';

function subject(protocol?: string): CondSubject {
  return {
    status: 0,
    method: 'GET',
    path: '/ws',
    query: {},
    reqHeaders: { upgrade: 'websocket' },
    resHeaders: {},
    resBody: '',
    reqBody: '',
    user: null,
    clientIp: '1.2.3.4',
    vars: {},
    ...(protocol ? { protocol } : {}),
  };
}

const cond = (p: string) => ({ op: 'pred' as const, field: 'protocol', cmp: 'eq' as const, value: p });

describe('条件 DSL：protocol 字段（v2.0.0-b2 二期）', () => {
  it('protocol 在白名单内，validateCondition 通过', () => {
    expect(isAllowedField('protocol')).toBe(true);
    const v = validateCondition({ op: 'and', children: [cond('websocket')] });
    expect(v.ok).toBe(true);
  });

  it('protocol 不接受子路径（protocol.x 非法）', () => {
    expect(isAllowedField('protocol.x')).toBe(false);
  });

  it('websocket 上下文命中 protocol=websocket', () => {
    const c = parseCondition(JSON.stringify({ op: 'and', children: [cond('websocket')] }));
    expect(evalCondition(c, subject('websocket'))).toBe(true);
    expect(evalCondition(c, subject('http'))).toBe(false);
  });

  it('未注入 protocol 时按 http 处理（向后兼容）', () => {
    const c = parseCondition(JSON.stringify({ op: 'and', children: [cond('http')] }));
    expect(evalCondition(c, subject())).toBe(true);
  });

  it('可与 header.upgrade 组合（旧写法继续有效）', () => {
    const c = parseCondition(
      JSON.stringify({
        op: 'and',
        children: [
          cond('websocket'),
          { op: 'pred', field: 'reqHeader.upgrade', cmp: 'eq', value: 'websocket' },
        ],
      }),
    );
    expect(evalCondition(c, subject('websocket'))).toBe(true);
  });
});
