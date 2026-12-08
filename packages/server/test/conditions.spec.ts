import { describe, expect, it, vi } from 'vitest';
import {
  MAX_BODY_SCAN_BYTES,
  conditionStage,
  describeCondition,
  evalCondition,
  isAllowedField,
  parseCondition,
  validateCondition,
  type CondNode,
  type CondSubject,
} from '../src/common/rewrite/conditions';

/** 构造一个可控的求值上下文；query 用 getter 以便断言短路 */
function makeSubject(overrides: Partial<CondSubject> = {}): CondSubject {
  return {
    status: 200,
    method: 'GET',
    path: 'user/getUserStatus',
    query: { page: '2' },
    reqHeaders: { 'x-token': 'abc', host: 'a.example' },
    resHeaders: { 'content-type': 'application/json' },
    resBody: '{"status":200,"msg":"ok"}',
    reqBody: '{"uid":"u-1"}',
    user: { id: 'u-1', role: 'admin', profile: { level: 3 } },
    clientIp: '10.0.0.8',
    vars: { token: 'tk-1' },
    ...overrides,
  };
}

/** 走文本 → parseCondition 的完整链路，确保配置非法时按恒真处理 */
function parse(json: string): CondNode | null {
  return parseCondition(json);
}

describe('validateCondition - 结构校验', () => {
  it('接受合法的 pred 与嵌套组合', () => {
    const raw = {
      op: 'and',
      children: [
        { op: 'pred', field: 'status', cmp: 'eq', value: 200 },
        { op: 'not', children: [{ op: 'pred', field: 'method', cmp: 'eq', value: 'POST' }] },
      ],
    };
    const res = validateCondition(raw);
    expect(res.ok).toBe(true);
  });

  it('拒绝未知字段（白名单外）', () => {
    const res = validateCondition({ op: 'pred', field: 'env.SECRET', cmp: 'eq', value: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('白名单');
  });

  it('拒绝未知 cmp', () => {
    const res = validateCondition({ op: 'pred', field: 'status', cmp: 'like', value: 1 });
    expect(res.ok).toBe(false);
  });

  it('拒绝空 children 与多子节点的 not', () => {
    expect(validateCondition({ op: 'and', children: [] }).ok).toBe(false);
    expect(
      validateCondition({
        op: 'not',
        children: [
          { op: 'pred', field: 'status', cmp: 'eq', value: 1 },
          { op: 'pred', field: 'status', cmp: 'eq', value: 2 },
        ],
      }).ok,
    ).toBe(false);
  });

  it('节点数超过 64 时拒绝', () => {
    const children = Array.from({ length: 64 }, () => ({ op: 'pred', field: 'status', cmp: 'eq', value: 200 }));
    const res = validateCondition({ op: 'or', children });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('节点数');
  });

  it('嵌套超过 6 层时拒绝', () => {
    let node: unknown = { op: 'pred', field: 'status', cmp: 'eq', value: 200 };
    for (let i = 0; i < 6; i += 1) node = { op: 'and', children: [node] };
    const res = validateCondition(node);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('嵌套');
  });

  it('正则超过 200 字符时拒绝', () => {
    const res = validateCondition({ op: 'pred', field: 'path', cmp: 'regex', value: 'a'.repeat(201) });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('正则长度');
  });

  it('in / nin 的 value 必须是数组', () => {
    expect(validateCondition({ op: 'pred', field: 'method', cmp: 'in', value: 'GET' }).ok).toBe(false);
    expect(validateCondition({ op: 'pred', field: 'method', cmp: 'in', value: ['GET', 'POST'] }).ok).toBe(true);
  });
});

describe('parseCondition - 读取期降级', () => {
  it('空值与非法 JSON 返回 null（= 恒真）', () => {
    expect(parseCondition('')).toBeNull();
    expect(parseCondition(null)).toBeNull();
    expect(parseCondition(undefined)).toBeNull();
    expect(parseCondition('{not json')).toBeNull();
    expect(parseCondition('"just a string"')).toBeNull();
  });

  it('白名单外的字段同样降级为 null', () => {
    expect(parseCondition('{"op":"pred","field":"env.HOME","cmp":"eq","value":"/root"}')).toBeNull();
  });

  it('合法配置解析出可求值的节点', () => {
    const node = parse('{"op":"pred","field":"status","cmp":"eq","value":200}');
    expect(node).not.toBeNull();
    expect(evalCondition(node, makeSubject())).toBe(true);
  });
});

describe('evalCondition - 每个 cmp 至少一例', () => {
  const subject = makeSubject();

  const cases: Array<[string, CondNode, boolean]> = [
    ['eq', { op: 'pred', field: 'status', cmp: 'eq', value: 200 }, true],
    ['ne', { op: 'pred', field: 'status', cmp: 'ne', value: 500 }, true],
    ['gt', { op: 'pred', field: 'status', cmp: 'gt', value: 199 }, true],
    ['gte', { op: 'pred', field: 'status', cmp: 'gte', value: 200 }, true],
    ['lt', { op: 'pred', field: 'status', cmp: 'lt', value: 201 }, true],
    ['lte', { op: 'pred', field: 'status', cmp: 'lte', value: 200 }, true],
    ['contains', { op: 'pred', field: 'path', cmp: 'contains', value: 'getUser' }, true],
    ['startsWith', { op: 'pred', field: 'path', cmp: 'startsWith', value: 'user/' }, true],
    ['endsWith', { op: 'pred', field: 'path', cmp: 'endsWith', value: 'Status' }, true],
    ['in', { op: 'pred', field: 'method', cmp: 'in', value: ['GET', 'POST'] }, true],
    ['nin', { op: 'pred', field: 'method', cmp: 'nin', value: ['POST'] }, true],
    ['exists', { op: 'pred', field: 'reqHeader.x-token', cmp: 'exists' }, true],
    ['regex', { op: 'pred', field: 'path', cmp: 'regex', value: '^user/.+Status$' }, true],
    ['notRegex', { op: 'pred', field: 'path', cmp: 'notRegex', value: '^admin/' }, true],
    ['lenGt', { op: 'pred', field: 'path', cmp: 'lenGt', value: 3 }, true],
    ['lenLt', { op: 'pred', field: 'path', cmp: 'lenLt', value: 100 }, true],
  ];

  for (const [name, node, expected] of cases) {
    it(`cmp=${name}`, () => {
      expect(evalCondition(node, subject)).toBe(expected);
    });
  }

  it('exists=false 时表示"不存在才算真"', () => {
    expect(evalCondition({ op: 'pred', field: 'reqHeader.x-missing', cmp: 'exists', value: false }, subject)).toBe(true);
    expect(evalCondition({ op: 'pred', field: 'reqHeader.x-token', cmp: 'exists', value: false }, subject)).toBe(false);
  });

  it('body / user / var / clientIp 字段可读', () => {
    expect(evalCondition({ op: 'pred', field: 'body', cmp: 'contains', value: '"msg":"ok"' }, subject)).toBe(true);
    expect(evalCondition({ op: 'pred', field: 'user.profile.level', cmp: 'gte', value: 3 }, subject)).toBe(true);
    expect(evalCondition({ op: 'pred', field: 'var.token', cmp: 'eq', value: 'tk-1' }, subject)).toBe(true);
    expect(evalCondition({ op: 'pred', field: 'clientIp', cmp: 'startsWith', value: '10.' }, subject)).toBe(true);
    expect(evalCondition({ op: 'pred', field: 'header.content-type', cmp: 'contains', value: 'json' }, subject)).toBe(true);
  });

  it('body 只扫前 8192 字节：靠后的内容不可见', () => {
    const resBody = 'x'.repeat(MAX_BODY_SCAN_BYTES) + 'NEEDLE_TAIL';
    const big = makeSubject({ resBody });
    expect(evalCondition({ op: 'pred', field: 'body', cmp: 'contains', value: 'NEEDLE_TAIL' }, big)).toBe(false);
    expect(evalCondition({ op: 'pred', field: 'body', cmp: 'contains', value: 'xxx' }, big)).toBe(true);
  });
});

describe('evalCondition - 布尔组合与短路', () => {
  it('and 全真才算真', () => {
    const node = parse(
      '{"op":"and","children":[{"op":"pred","field":"status","cmp":"eq","value":200},{"op":"pred","field":"method","cmp":"eq","value":"GET"}]}',
    );
    expect(evalCondition(node, makeSubject())).toBe(true);
    expect(evalCondition(node, makeSubject({ method: 'POST' }))).toBe(false);
  });

  it('or 任一为真即真', () => {
    const node = parse(
      '{"op":"or","children":[{"op":"pred","field":"status","cmp":"eq","value":500},{"op":"pred","field":"method","cmp":"eq","value":"GET"}]}',
    );
    expect(evalCondition(node, makeSubject())).toBe(true);
  });

  it('not 取反', () => {
    const node = parse('{"op":"not","children":[{"op":"pred","field":"status","cmp":"eq","value":200}]}');
    expect(evalCondition(node, makeSubject())).toBe(false);
    expect(evalCondition(node, makeSubject({ status: 404 }))).toBe(true);
  });

  it('or 短路：前一个为真时不再读取后面的字段', () => {
    const getter = vi.fn(() => ({ page: '2' }));
    const subject = makeSubject();
    Object.defineProperty(subject, 'query', { get: getter, configurable: true });
    const node = parse(
      '{"op":"or","children":[{"op":"pred","field":"status","cmp":"eq","value":200},{"op":"pred","field":"query.never","cmp":"eq","value":"x"}]}',
    );
    expect(evalCondition(node, subject)).toBe(true);
    expect(getter).not.toHaveBeenCalled();
  });

  it('and 短路：前一个为假时不再读取后面的字段', () => {
    const getter = vi.fn(() => ({ page: '2' }));
    const subject = makeSubject();
    Object.defineProperty(subject, 'query', { get: getter, configurable: true });
    const node = parse(
      '{"op":"and","children":[{"op":"pred","field":"status","cmp":"eq","value":500},{"op":"pred","field":"query.never","cmp":"eq","value":"x"}]}',
    );
    expect(evalCondition(node, subject)).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });

  it('空条件（null）恒真', () => {
    expect(evalCondition(null, makeSubject())).toBe(true);
  });
});

describe('evalCondition - fail-open', () => {
  it('运行期异常返回 true，不抛给调用方', () => {
    const subject = makeSubject();
    // 把 user 换成会抛异常的代理对象，求值时必然异常
    Object.defineProperty(subject, 'user', {
      get() {
        throw new Error('boom');
      },
      configurable: true,
    });
    const node = parse('{"op":"pred","field":"user.id","cmp":"eq","value":"u-1"}');
    expect(() => evalCondition(node, subject)).not.toThrow();
    expect(evalCondition(node, subject)).toBe(true);
  });
});

describe('conditionStage - 阶段判定', () => {
  it('纯请求字段属于 request', () => {
    expect(conditionStage(parse('{"op":"pred","field":"method","cmp":"eq","value":"GET"}'))).toBe('request');
    expect(conditionStage(parse('{"op":"pred","field":"query.page","cmp":"eq","value":"2"}'))).toBe('request');
    expect(conditionStage(parse('{"op":"pred","field":"reqHeader.x-token","cmp":"exists"}'))).toBe('request');
  });

  it('status / header.* / body 属于 response', () => {
    expect(conditionStage(parse('{"op":"pred","field":"status","cmp":"eq","value":200}'))).toBe('response');
    expect(conditionStage(parse('{"op":"pred","field":"header.content-type","cmp":"contains","value":"json"}'))).toBe(
      'response',
    );
    expect(conditionStage(parse('{"op":"pred","field":"body","cmp":"contains","value":"ok"}'))).toBe('response');
  });

  it('任意子节点引用响应字段即整体归 response', () => {
    const node = parse(
      '{"op":"and","children":[{"op":"pred","field":"method","cmp":"eq","value":"GET"},{"op":"pred","field":"status","cmp":"gte","value":500}]}',
    );
    expect(conditionStage(node)).toBe('response');
  });

  it('空条件默认 request（避免无谓的响应期二次求值）', () => {
    expect(conditionStage(null)).toBe('request');
  });
});

describe('describeCondition / isAllowedField', () => {
  it('输出可读描述', () => {
    const node = parse(
      '{"op":"and","children":[{"op":"pred","field":"status","cmp":"eq","value":200},{"op":"pred","field":"path","cmp":"regex","value":"^user/","flags":"i"}]}',
    );
    const text = describeCondition(node);
    expect(text).toContain('status eq 200');
    expect(text).toContain('path regex "^user/" flags=i');
    expect(describeCondition(null)).toBe('always');
  });

  it('字段白名单逐项校验', () => {
    expect(isAllowedField('status')).toBe(true);
    expect(isAllowedField('body')).toBe(true);
    expect(isAllowedField('query.page')).toBe(true);
    expect(isAllowedField('header.x-a')).toBe(true);
    expect(isAllowedField('reqHeader.x-a')).toBe(true);
    expect(isAllowedField('user.profile.level')).toBe(true);
    expect(isAllowedField('var.token')).toBe(true);
    expect(isAllowedField('clientIp')).toBe(true);
    expect(isAllowedField('status.code')).toBe(false);
    expect(isAllowedField('query')).toBe(false);
    expect(isAllowedField('user.__proto__')).toBe(false);
    expect(isAllowedField('')).toBe(false);
  });
});
