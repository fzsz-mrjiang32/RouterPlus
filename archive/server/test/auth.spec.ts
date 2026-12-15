import { describe, expect, it } from 'vitest';
import type { ExecutionContext } from '@nestjs/common';
import { JwtAuthGuard, extractToken } from '../src/auth/jwt-auth.guard';

function httpCtx(req: Record<string, unknown>): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }),
    getClass: () => class {},
    getHandler: () => () => undefined,
    getArgs: () => [],
    getArgByIndex: () => undefined,
    switchToRpc: () => ({}) as never,
    switchToWs: () => ({}) as never,
  } as unknown as ExecutionContext;
}

describe('extractToken', () => {
  it('优先读取 cookie', () => {
    expect(extractToken({ cookies: { cc_token: 'abc' }, headers: {} } as never)).toBe('abc');
  });

  it('回退到 Bearer', () => {
    expect(extractToken({ cookies: {}, headers: { authorization: 'Bearer xyz' } } as never)).toBe('xyz');
  });

  it('两者都没有返回 null', () => {
    expect(extractToken({ cookies: {}, headers: {} } as never)).toBeNull();
  });
});

describe('JwtAuthGuard', () => {
  it('无 token 抛 401', () => {
    const guard = new JwtAuthGuard({ verify: () => ({}) } as never);
    expect(() => guard.canActivate(httpCtx({ cookies: {}, headers: {} }))).toThrow();
  });

  it('有效 token 通过并写入 req.user', () => {
    const guard = new JwtAuthGuard({ verify: () => ({ sub: 'admin', role: 'admin' }) } as never);
    const req: Record<string, unknown> = { cookies: { cc_token: 'ok' }, headers: {} };
    expect(guard.canActivate(httpCtx(req))).toBe(true);
    expect(req.user).toEqual({ sub: 'admin', role: 'admin' });
  });

  it('verify 抛错时返回 401', () => {
    const guard = new JwtAuthGuard({
      verify: () => {
        throw new Error('invalid');
      },
    } as never);
    expect(() => guard.canActivate(httpCtx({ cookies: { cc_token: 'bad' }, headers: {} }))).toThrow();
  });
});
