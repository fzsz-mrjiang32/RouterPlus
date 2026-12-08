import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyHeaderRewrite } from '../src/common/rewrite/header-rewrite';
import { safeRegExp } from '../src/common/rewrite/regex-guard';
import { resolveTemplate, resolveVar } from '../src/common/rewrite/variables';
import { runRewriteSteps } from '../src/common/rewrite/steps';
import type { RewriteContext, RewriteStep, RewriteWorkspace } from '../src/common/rewrite/types';

function makeCtx(overrides: Partial<RewriteContext> = {}): RewriteContext {
  return {
    clientIp: '10.0.0.8',
    method: 'GET',
    path: 'user/getUserStatus',
    query: { a: '1' },
    reqHeaders: { host: 'old.example', 'x-token': 'abc123', 'content-length': '3' },
    resHeaders: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    resBody: '{"data":{"level":1}}',
    user: { id: 'u-1', role: 'admin' },
    vars: {},
    ...overrides,
  };
}

function makeWs(ctx: RewriteContext): RewriteWorkspace {
  return {
    reqHeaders: { ...ctx.reqHeaders },
    resHeaders: { ...ctx.resHeaders },
    resBodyBuf: ctx.resBody,
    vars: {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('applyHeaderRewrite - FULL', () => {
  it('整体替换请求头集合', () => {
    const out = applyHeaderRewrite(
      { host: 'old.example', 'content-length': '5', 'x-old': '1' },
      { mode: 'FULL', full: { 'x-new': 'v', 'X-Upper': '{{method}}' } },
      makeCtx(),
      'req',
    );
    expect(out['x-new']).toBe('v');
    expect(out['x-upper']).toBe('GET');
    expect(out['x-old']).toBeUndefined();
  });

  it('请求保护名单不可改写：host / content-length', () => {
    const out = applyHeaderRewrite(
      { host: 'real.example', 'content-length': '5', connection: 'keep-alive' },
      { mode: 'FULL', full: { host: 'evil.example', 'content-length': '999', connection: 'close' } },
      makeCtx(),
      'req',
    );
    expect(out).toMatchObject({ host: 'real.example', 'content-length': '5', connection: 'keep-alive' });
  });

  it('响应保护名单不可改写：content-encoding / connection', () => {
    const out = applyHeaderRewrite(
      { 'content-encoding': 'gzip', connection: 'keep-alive' },
      { mode: 'FULL', full: { 'content-encoding': 'br', connection: 'close', 'x-ok': '1' } },
      makeCtx(),
      'res',
    );
    expect(out['content-encoding']).toBe('gzip');
    expect(out.connection).toBe('keep-alive');
    expect(out['x-ok']).toBe('1');
  });
});

describe('applyHeaderRewrite - JSON_PATH', () => {
  it('对目标头的值做点路径覆写', () => {
    const out = applyHeaderRewrite(
      { 'X-Meta': '{"a":{"b":1}}' },
      { mode: 'JSON_PATH', target: 'x-meta', jsonPath: { 'a.b': 2 } },
      makeCtx(),
      'res',
    );
    expect(JSON.parse(out['x-meta'])).toEqual({ a: { b: 2 } });
  });

  it('目标头不是合法 JSON 时跳过，原值保留', () => {
    const out = applyHeaderRewrite(
      { 'x-meta': 'not-json' },
      { mode: 'JSON_PATH', target: 'x-meta', jsonPath: { a: 1 } },
      makeCtx(),
      'res',
    );
    expect(out['x-meta']).toBe('not-json');
  });
});

describe('applyHeaderRewrite - REGEX', () => {
  it('用安全正则替换目标头值，replacement 支持模板变量', () => {
    const out = applyHeaderRewrite(
      { 'x-tag': 'foo:foo' },
      { mode: 'REGEX', target: 'X-Tag', regex: { pattern: 'foo', flags: 'g', replacement: '{{method}}' } },
      makeCtx(),
      'req',
    );
    expect(out['x-tag']).toBe('GET:GET');
  });

  it('非法正则跳过，头值不变', () => {
    const out = applyHeaderRewrite(
      { 'x-tag': 'keep' },
      { mode: 'REGEX', target: 'x-tag', regex: { pattern: '[', flags: '', replacement: 'x' } },
      makeCtx(),
      'req',
    );
    expect(out['x-tag']).toBe('keep');
  });
});

describe('头删除与大小写', () => {
  it('remove 大小写不敏感，且不能删保护头', () => {
    const out = applyHeaderRewrite(
      { Host: 'real.example', 'X-Remove': 'yes', 'x-keep': 'ok' },
      { mode: 'JSON_PATH', target: 'x-keep', jsonPath: {}, remove: ['x-remove', 'HOST'] },
      makeCtx(),
      'req',
    );
    expect(out.host).toBe('real.example');
    expect(out['x-remove']).toBeUndefined();
    expect(out['x-keep']).toBe('ok');
  });
});

describe('变量白名单', () => {
  it('解析 clientIp / method / req.header / user / query', () => {
    const ctx = makeCtx();
    expect(resolveVar('clientIp', ctx)).toBe('10.0.0.8');
    expect(resolveVar('method', ctx)).toBe('GET');
    expect(resolveVar('req.header.X-Token', ctx)).toBe('abc123');
    expect(resolveVar('user.role', ctx)).toBe('admin');
    expect(resolveVar('query.a', ctx)).toBe('1');
  });

  it('未知变量与原型链注入返回空串', () => {
    const ctx = makeCtx();
    expect(resolveTemplate('{{constructor}}', ctx)).toBe('');
    expect(resolveTemplate('{{user.__proto__}}', ctx)).toBe('');
    expect(resolveTemplate('{{local.prototype}}', ctx)).toBe('');
    expect(resolveTemplate('{{does.not.exist}}', ctx)).toBe('');
  });

  it('resp.body 点路径与 local 变量可读', () => {
    const ctx = makeCtx();
    ctx.vars.foo = 'bar';
    expect(resolveVar('resp.body.data.level', ctx)).toBe('1');
    expect(resolveVar('local.foo', ctx)).toBe('bar');
    expect(resolveTemplate('{{method}}-{{local.foo}}', ctx)).toBe('GET-bar');
  });

  it('单值截断到 8KB，替换次数不超过 64', () => {
    const ctx = makeCtx({ method: 'M'.repeat(9000) });
    expect(resolveVar('method', ctx).length).toBe(8192);
    const tpl = '{{method}}'.repeat(100);
    const out = resolveTemplate(tpl, makeCtx());
    // 64 次之后停止替换，剩余原文保留（不无限展开）
    expect(out).toContain('{{method}}');
    expect(out.length).toBeLessThan(tpl.length);
  });
});

describe('safeRegExp', () => {
  it('允许 gims 四种标志', () => {
    expect(safeRegExp('a+', 'gims')?.flags).toBe('gims');
  });

  it('pattern 超过 256 返回 null', () => {
    expect(safeRegExp('a'.repeat(257))).toBeNull();
  });

  it('非白名单 flags 返回 null', () => {
    expect(safeRegExp('a', 'u')).toBeNull();
    expect(safeRegExp('a', 'y')).toBeNull();
  });

  it('编译失败返回 null', () => {
    expect(safeRegExp('(', '')).toBeNull();
  });
});

describe('runRewriteSteps', () => {
  it('线性执行，setVar 结果可被 local 读取', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const steps: RewriteStep[] = [
      { op: 'setVar', name: 'token', value: '{{req.header.x-token}}' },
      { op: 'setHeader', dir: 'req', name: 'x-auth', value: '{{local.token}}' },
      { op: 'setHeader', dir: 'res', name: 'x-method', value: '{{method}}' },
      { op: 'removeHeader', dir: 'req', name: 'x-token' },
    ];
    runRewriteSteps(steps, ws, ctx);
    expect(ws.vars.token).toBe('abc123');
    expect(ws.reqHeaders['x-auth']).toBe('abc123');
    expect(ws.resHeaders['x-method']).toBe('GET');
    expect(ws.reqHeaders['x-token']).toBeUndefined();
  });

  it('jsonPath 与 regex 步骤生效', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteSteps(
      [
        { op: 'jsonPath', path: 'data.level', value: 2 },
        { op: 'regex', dir: 'res', target: 'content-type', pattern: 'application', flags: '', replacement: 'text' },
      ],
      ws,
      ctx,
    );
    expect(JSON.parse(ws.resBodyBuf)).toEqual({ data: { level: 2 } });
    expect(ws.resHeaders['content-type']).toBe('text/json');
  });

  it('步数上限 20', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const steps: RewriteStep[] = Array.from({ length: 25 }, (_, i) => ({
      op: 'setHeader' as const,
      dir: 'req' as const,
      name: `x-step-${i}`,
      value: '1',
    }));
    runRewriteSteps(steps, ws, ctx);
    expect(Object.keys(ws.reqHeaders).filter((k) => k.startsWith('x-step-'))).toHaveLength(20);
    expect(ws.reqHeaders['x-step-19']).toBe('1');
    expect(ws.reqHeaders['x-step-20']).toBeUndefined();
  });

  it('delay 累计上限 5000ms', () => {
    const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => 'ok');
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const steps: RewriteStep[] = Array.from({ length: 6 }, () => ({ op: 'delay' as const, ms: 1000 }));
    runRewriteSteps(steps, ws, ctx);
    expect(wait).toHaveBeenCalledTimes(5);
  });

  it('保护头不允许步骤改写', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteSteps(
      [
        { op: 'setHeader', dir: 'req', name: 'host', value: 'evil' },
        { op: 'removeHeader', dir: 'res', name: 'content-encoding' },
      ],
      ws,
      ctx,
    );
    expect(ws.reqHeaders.host).toBe('old.example');
    expect(ws.resHeaders['content-encoding']).toBe('gzip');
  });
});
