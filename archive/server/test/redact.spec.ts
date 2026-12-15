import { describe, expect, it } from 'vitest';
import { MASK, redactBody, redactHeaders, redactObject } from '../src/common/redact';

describe('redactObject', () => {
  it('核心敏感字段替换为 ***', () => {
    const out = redactObject({
      user: 'alice',
      password: 'p@ss',
      token: 'abc',
      device_key: 'SN123',
      nested: { authorization: 'Bearer x', keep: 1 },
    });
    expect(out).toEqual({
      user: 'alice',
      password: MASK,
      token: MASK,
      device_key: MASK,
      nested: { authorization: MASK, keep: 1 },
    });
  });

  it('数组元素同样递归处理', () => {
    expect(redactObject([{ token: 't1' }, { token: 't2' }])).toEqual([{ token: MASK }, { token: MASK }]);
  });
});

describe('redactHeaders', () => {
  it('header 名大小写不敏感', () => {
    const out = redactHeaders({ Authorization: 'x', 'Content-Type': 'application/json' });
    expect(out.Authorization).toBe(MASK);
    expect(out['Content-Type']).toBe('application/json');
  });
});

describe('redactBody', () => {
  it('JSON body 深脱敏', () => {
    const out = redactBody('application/json', JSON.stringify({ password: 'x', data: { token: 'y' } }));
    expect(JSON.parse(out)).toEqual({ password: MASK, data: { token: MASK } });
  });

  it('表单 body 逐字段替换，其余字段原样保留', () => {
    const out = redactBody(
      'application/x-www-form-urlencoded',
      'user_id=1&password=x&device_key=SN9&keep=ok',
    );
    const params = new URLSearchParams(out);
    expect(params.get('password')).toBe(MASK);
    expect(params.get('device_key')).toBe(MASK);
    expect(params.get('user_id')).toBe('1');
    expect(params.get('keep')).toBe('ok');
  });

  it('未知文本类型原样透传（不破坏未给出的字段）', () => {
    expect(redactBody('text/plain', 'password=x')).toBe('password=x');
  });
});
