import { describe, expect, it, vi } from 'vitest';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { RawDownloadTokenService } from '../src/traffic/raw-download-token.service';
import { RawAccessGuard } from '../src/traffic/raw-access.guard';

/**
 * 原文下载 token（F10.28）：60s 有效 + 一次性 jti 用后即焚 + tid 绑定；裸 URL 401 回归。
 */
const SECRET = 'unit-test-secret';

function makeTokenService(): RawDownloadTokenService {
  const jwt = new JwtService({ secret: SECRET });
  return new RawDownloadTokenService(jwt);
}

describe('RawDownloadTokenService', () => {
  it('签发的 token 可通过校验（tid 绑定）', () => {
    const svc = makeTokenService();
    const token = svc.issue('traffic-1');
    expect(svc.verify('traffic-1', token)).toBe(true);
  });

  it('一次性：第二次校验拒绝（jti 用后即焚，哪怕仍在 60s 内）', () => {
    const svc = makeTokenService();
    const token = svc.issue('traffic-1');
    expect(svc.verify('traffic-1', token)).toBe(true);
    expect(() => svc.verify('traffic-1', token)).toThrow(UnauthorizedException);
  });

  it('60s 时效：超过有效期后即使 jti 未消费也拒绝（短时效锁定）', () => {
    // jsonwebtoken 校验 exp 用 Date.now()，vitest fake timers 可控时钟
    vi.useFakeTimers();
    try {
      const svc = makeTokenService();
      const token = svc.issue('t-exp');
      vi.setSystemTime(Date.now() + 61_000);
      expect(() => svc.verify('t-exp', token)).toThrow(UnauthorizedException);
    } finally {
      vi.useRealTimers();
    }
  });

  it('60s 内、jti 未消费 → 仍有效（时效上界不误伤）', () => {
    vi.useFakeTimers();
    try {
      const svc = makeTokenService();
      const token = svc.issue('t-ok');
      vi.setSystemTime(Date.now() + 59_000);
      expect(svc.verify('t-ok', token)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tid 不匹配拒绝（token 绑定到 TrafficLog id）', () => {
    const svc = makeTokenService();
    const token = svc.issue('traffic-1');
    expect(() => svc.verify('traffic-2', token)).toThrow(UnauthorizedException);
  });

  it('伪造 / 乱写 token 拒绝', () => {
    const svc = makeTokenService();
    expect(() => svc.verify('traffic-1', 'not-a-jwt')).toThrow(UnauthorizedException);
    const other = new JwtService({ secret: 'other-secret' });
    const forged = other.sign({ sub: 'raw', tid: 'traffic-1', jti: 'x' });
    expect(() => svc.verify('traffic-1', forged)).toThrow(UnauthorizedException);
  });

  it('控制台登录 JWT（sub=admin）不能当下载 token 用', () => {
    const svc = makeTokenService();
    const jwt = new JwtService({ secret: SECRET });
    const adminToken = jwt.sign({ sub: 'admin', role: 'admin', sid: 's1' });
    expect(() => svc.verify('traffic-1', adminToken)).toThrow(UnauthorizedException);
  });
});

describe('RawAccessGuard：双通道', () => {
  function makeGuard(): { guard: RawAccessGuard; issuer: RawDownloadTokenService } {
    const jwt = new JwtService({ secret: SECRET });
    const issuer = makeTokenService();
    // adminSession 传 undefined（@Optional 注入在单测场景缺失）：退化为仅验签
    return { guard: new RawAccessGuard(jwt, issuer, undefined as never), issuer };
  }

  function ctxOf(params: Record<string, string>, query: Record<string, string>, headers: Record<string, string>) {
    return {
      switchToHttp: () => ({ getRequest: () => ({ params, query, headers }) }),
      getType: () => 'http',
    } as never;
  }

  it('带合法 ?token= → 放行（无 Cookie 的外部下载器场景）', () => {
    const { guard, issuer } = makeGuard();
    const token = issuer.issue('t1');
    expect(guard.canActivate(ctxOf({ id: 't1' }, { token }, {}))).toBe(true);
  });

  it('带 Bearer JWT（无 raw token）→ 走既有 JwtAuthGuard 口径放行', () => {
    const { guard } = makeGuard();
    const jwt = new JwtService({ secret: SECRET });
    const admin = jwt.sign({ sub: 'admin', role: 'admin' });
    expect(guard.canActivate(ctxOf({ id: 't1' }, {}, { authorization: `Bearer ${admin}` }))).toBe(true);
  });

  it('裸 URL（无凭据无 token）→ 401（回归锁定）', () => {
    const { guard } = makeGuard();
    expect(() => guard.canActivate(ctxOf({ id: 't1' }, {}, {}))).toThrow(UnauthorizedException);
  });

  it('伪造 token → 401', () => {
    const { guard } = makeGuard();
    expect(() => guard.canActivate(ctxOf({ id: 't1' }, { token: 'forged' }, {}))).toThrow(UnauthorizedException);
  });
});
