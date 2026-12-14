import { describe, expect, it } from 'vitest';
import type { Rule } from '@prisma/client';
import { pickWsAction, wsMethodMatches } from '../src/proxy/ws-rules.service';

function rule(patch: Partial<Rule>): Rule {
  return {
    id: 'r',
    name: 'r',
    enabled: true,
    priority: 100,
    matchMethod: 'GET',
    matchPath: '/*',
    action: 'pass',
    mockStatus: null,
    mockBody: null,
    redirectTo: null,
    redirectStatus: 302,
    passthroughUrl: null,
    condition: '',
    rewriteMode: 'LEGACY',
    userGroupScope: 'all',
    dropMode: 'reset',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...patch,
  } as Rule;
}

describe('WebSocket 规则动作判定', () => {
  it('无规则 → 透传', () => {
    expect(pickWsAction([])).toEqual({ kind: 'pass' });
  });

  it('动作优先级 drop > redirect > deny > mock', () => {
    const rules = [
      rule({ action: 'mock', priority: 999 }),
      rule({ action: 'deny', priority: 100 }),
      rule({ action: 'redirect', priority: 50, redirectTo: 'wss://new', redirectStatus: 301 }),
      rule({ action: 'drop', priority: 1 }),
    ];
    expect(pickWsAction(rules)).toEqual({ kind: 'drop' });
  });

  it('redirect 携带目标与合法状态码（非法回退 302）', () => {
    expect(pickWsAction([rule({ action: 'redirect', redirectTo: 'wss://x', redirectStatus: 307 })])).toEqual({
      kind: 'redirect', to: 'wss://x', status: 307,
    });
    expect(pickWsAction([rule({ action: 'redirect', redirectTo: 'wss://x', redirectStatus: 999 })])).toMatchObject({
      kind: 'redirect', status: 302,
    });
  });

  it('block 与 deny 同为拒绝（403）', () => {
    expect(pickWsAction([rule({ action: 'block' })])).toEqual({ kind: 'deny' });
    expect(pickWsAction([rule({ action: 'deny' })])).toEqual({ kind: 'deny' });
  });

  it('mock 携带状态码与响应体', () => {
    const a = pickWsAction([rule({ action: 'mock', mockStatus: 503, mockBody: 'busy' } as Partial<Rule>)]);
    expect(a).toMatchObject({ kind: 'mock', status: 503, body: 'busy' });
  });

  it('passthrough 带 URL → tunnel；不带 → 透传默认上游', () => {
    expect(pickWsAction([rule({ action: 'passthrough', passthroughUrl: 'wss://up' })])).toEqual({
      kind: 'tunnel', upstream: 'wss://up',
    });
    expect(pickWsAction([rule({ action: 'passthrough', passthroughUrl: null })])).toEqual({ kind: 'pass' });
  });

  it('未知动作忽略', () => {
    expect(pickWsAction([rule({ action: 'weird' })])).toEqual({ kind: 'pass' });
  });

  it('method 匹配：GET 与 * 允许，POST 拒绝', () => {
    expect(wsMethodMatches({ matchMethod: 'GET' })).toBe(true);
    expect(wsMethodMatches({ matchMethod: 'GET,POST' })).toBe(true);
    expect(wsMethodMatches({ matchMethod: '*' })).toBe(true);
    expect(wsMethodMatches({ matchMethod: 'POST' })).toBe(false);
    expect(wsMethodMatches({ matchMethod: null })).toBe(true);
  });
});
