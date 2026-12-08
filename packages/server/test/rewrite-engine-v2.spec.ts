import { describe, expect, it } from 'vitest';
import {
  capabilitiesOf,
  canRewriteBody,
  isJsonContentType,
  isRequestStep,
  isResponseStep,
  normalizeRewriteMode,
} from '../src/common/rewrite/phases';
import { runRewriteSteps } from '../src/common/rewrite/steps';
import {
  RewriteScriptError,
  runRewriteScript,
  validateRewriteScript,
} from '../src/common/rewrite/script-sandbox';
import type { RewriteContext, RewriteStep, RewriteWorkspace } from '../src/common/rewrite/types';

function makeCtx(overrides: Partial<RewriteContext> = {}): RewriteContext {
  return {
    clientIp: '10.0.0.8',
    method: 'GET',
    path: 'api/test',
    query: { a: '1' },
    reqHeaders: { host: 'old.example', 'x-token': 'abc' },
    resHeaders: { 'content-type': 'application/json', server: 'nginx' },
    resBody: '{"data":{"level":1},"name":"old"}',
    user: { accountKey: 'u1', userName: 'alice' },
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

describe('rewriteMode 四态 - capabilitiesOf', () => {
  it('AUTO 跑全部能力', () => {
    expect(capabilitiesOf('AUTO')).toEqual({ legacyFields: true, headers: true, steps: true });
  });
  it('LEGACY 兼容存量跑全部', () => {
    expect(capabilitiesOf('LEGACY')).toEqual({ legacyFields: true, headers: true, steps: true });
  });
  it('HEADERS 只跑头改写', () => {
    expect(capabilitiesOf('HEADERS')).toEqual({ legacyFields: false, headers: true, steps: false });
  });
  it('STEPS 只跑步骤', () => {
    expect(capabilitiesOf('STEPS')).toEqual({ legacyFields: false, headers: false, steps: true });
  });
  it('未知/空值归一到 AUTO', () => {
    expect(normalizeRewriteMode('weird')).toBe('AUTO');
    expect(normalizeRewriteMode(null)).toBe('AUTO');
    expect(capabilitiesOf('weird')).toEqual(capabilitiesOf('AUTO'));
  });
});

describe('步骤阶段判定（含 script）', () => {
  it('script 按 phase 分到 req/res', () => {
    const req: RewriteStep = { op: 'script', phase: 'req', code: '' };
    const res: RewriteStep = { op: 'script', phase: 'res', code: '' };
    expect(isRequestStep(req)).toBe(true);
    expect(isRequestStep(res)).toBe(false);
    expect(isResponseStep(res)).toBe(true);
    expect(isResponseStep(req)).toBe(false);
  });
  it('jsonPath 只在响应期跑，setVar/delay 只在请求期跑', () => {
    expect(isResponseStep({ op: 'jsonPath', path: 'a', value: 1 })).toBe(true);
    expect(isRequestStep({ op: 'setVar', name: 'x', value: '1' })).toBe(true);
  });
});

describe('体改写 content-type 判定', () => {
  it('JSON / HTML / XML / JS / 纯文本 / 空 均可改', () => {
    for (const ct of ['application/json', 'text/html; charset=utf-8', 'application/xml', 'application/javascript', 'text/plain', '', null]) {
      expect(canRewriteBody(ct)).toBe(true);
    }
  });
  it('二进制不可改体', () => {
    for (const ct of ['image/png', 'application/octet-stream', 'audio/mpeg']) {
      expect(canRewriteBody(ct)).toBe(false);
    }
  });
  it('只有 json 才走 JSON patch', () => {
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/html')).toBe(false);
  });
});

describe('script 沙箱 - 保存时校验', () => {
  it('合法脚本通过', () => {
    expect(validateRewriteScript("ctx.setHeader('res', 'x-a', '1')")).toBeNull();
  });
  it('语法错误被拦下', () => {
    expect(validateRewriteScript('ctx.setHeader(')).toContain('语法错误');
  });
  it('超长脚本被拦下', () => {
    expect(validateRewriteScript('x'.repeat(32 * 1024 + 10))).toContain('上限');
  });
  it('空脚本视为合法（跳过）', () => {
    expect(validateRewriteScript('')).toBeNull();
  });
});

describe('script 沙箱 - 执行', () => {
  it('可以改响应头/响应体/变量', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteScript(
      "setHeader('res','x-trace','abc'); setVar('total', 2); setBody('{\"ok\":true}');",
      ctx,
      ws,
    );
    expect(ws.resHeaders['x-trace']).toBe('abc');
    expect(ws.vars['total']).toBe('2');
    expect(ws.resBodyBuf).toBe('{"ok":true}');
  });
  it('能读到 ctx 只读快照', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteScript("setHeader('res','x-path', ctx.path); setHeader('res','x-n', String(ctx.resJson.data.level));", ctx, ws);
    expect(ws.resHeaders['x-path']).toBe('api/test');
    expect(ws.resHeaders['x-n']).toBe('1');
  });
  it('受保护头改不动', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const before = ws.resHeaders['content-encoding'];
    runRewriteScript("setHeader('res','content-encoding','gzip2');", ctx, ws);
    expect(ws.resHeaders['content-encoding']).toBe(before);
  });
  it('非法变量名/危险头被拦', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteScript("setVar('__proto__','x'); setHeader('res','__proto__','y');", ctx, ws);
    expect(Object.prototype.hasOwnProperty.call(ws.vars, '__proto__')).toBe(false);
  });
  it('运行时异常不影响其余写操作', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteScript("setHeader('res','x-before','1'); throw new Error('boom'); setHeader('res','x-after','2');", ctx, ws);
    expect(ws.resHeaders['x-before']).toBe('1');
  });
  it('死循环被 50ms 超时中断，不卡死', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const t0 = Date.now();
    runRewriteScript('while(true){}', ctx, ws);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('拿不到 require/process（沙箱逃逸尝试失败）', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    runRewriteScript(
      "try { setHeader('res','x-esc', typeof require + '/' + typeof process + '/' + typeof globalThis.process); } catch(e) { setHeader('res','x-esc','blocked'); }",
      ctx,
      ws,
    );
    // 这些全局在 vm 沙箱里不是宿主的 require/process；值不是 'function/object'
    expect(ws.resHeaders['x-esc']).not.toContain('function/object');
  });
  it('RewriteScriptError 是可识别的错误类型', () => {
    expect(new RewriteScriptError('x')).toBeInstanceOf(Error);
  });
});

describe('steps 集成 script 步骤', () => {
  it('runRewriteSteps 能执行 script 步骤', () => {
    const ctx = makeCtx();
    const ws = makeWs(ctx);
    const steps: RewriteStep[] = [
      { op: 'setVar', name: 'seed', value: '5' },
      { op: 'script', phase: 'res', code: "setHeader('res','x-seed', ctx.vars.seed)" },
    ];
    runRewriteSteps(steps, ws, ctx);
    expect(ws.resHeaders['x-seed']).toBe('5');
  });
});
