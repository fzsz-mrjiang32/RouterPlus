import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Rule } from '@prisma/client';
import { toEngineRules } from '../src/engine/engine.service';
import { controlBaseUrl, dataBaseUrl, resolveEngineBin } from '../src/engine/engine-paths';

/** 造一条最小 Rule，只覆盖映射用到的字段 */
function rule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 'r1',
    name: 'test',
    enabled: true,
    priority: 100,
    matchMethod: '*',
    matchPath: '/api/*',
    action: 'pass',
    mockStatus: null,
    mockBody: null,
    rewritePatch: null,
    rewriteJsonPatch: null,
    rewriteReqBody: null,
    scopeSiteIds: null,
    delayMs: null,
    note: null,
    rewriteMode: 'LEGACY',
    rewriteResHeaders: '{}',
    rewriteReqHeaders: '{}',
    rewriteSteps: '[]',
    rewriteVariables: '{}',
    ruleGroupId: null,
    userGroupScope: '',
    dropMode: 'silent',
    redirectTo: null,
    redirectStatus: 302,
    overrideStatus: null,
    condition: '',
    responseFile: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Rule;
}

describe('toEngineRules：DB 规则 → engine 规则映射', () => {
  it('block → deny，drop → drop', () => {
    expect(toEngineRules(rule({ action: 'block' }))[0].action).toBe('deny');
    expect(toEngineRules(rule({ action: 'drop' }))[0].action).toBe('drop');
  });

  it('mock → mock（含 status/body），rewrite/passthrough/allow → pass', () => {
    const mocked = toEngineRules(rule({ action: 'mock', mockStatus: 418, mockBody: 'teapot' }))[0].action;
    expect(mocked).toEqual({ mock: { status: 418, body: 'teapot' } });
    for (const action of ['allow', 'rewrite', 'passthrough']) {
      expect(toEngineRules(rule({ action }))[0].action).toBe('pass');
    }
  });

  it('redirect → redirect（含 status/location），非法状态码落 302（v2.0.0-a6）', () => {
    const ok = toEngineRules(rule({
      action: 'redirect',
      redirectStatus: 301,
      redirectTo: 'https://bots.example.com/$1',
    }))[0].action;
    expect(ok).toEqual({ redirect: { status: 301, location: 'https://bots.example.com/$1' } });

    // 非法/缺失状态码一律落 302
    const fallback = toEngineRules(rule({ action: 'redirect', redirectStatus: 999, redirectTo: '/x' }))[0].action;
    expect(fallback).toEqual({ redirect: { status: 302, location: '/x' } });
    const missing = toEngineRules(rule({ action: 'redirect', redirectTo: '/x' }))[0].action;
    expect(missing).toEqual({ redirect: { status: 302, location: '/x' } });
  });

  it('rewriteReqHeaders 随载荷下发；空/{} 不下发（v2.0.0-a7）', () => {
    const rw = JSON.stringify({ mode: 'FULL', full: { 'X-Trace': 'abc' } });
    const [withRw] = toEngineRules(rule({ rewriteReqHeaders: rw }));
    expect(withRw.rewrite_req_headers).toBe(rw);

    for (const empty of ['', '{}', '  ', 'null', null]) {
      const [p] = toEngineRules(rule({ rewriteReqHeaders: empty as string | null }));
      expect(p.rewrite_req_headers).toBeUndefined();
    }
  });

  it('rewriteResHeaders / rewriteReqBody 随载荷下发，受 rewriteMode 能力位约束（v2.0.0-a8）', () => {
    const res = JSON.stringify({ mode: 'FULL', full: { 'X-Edge': '1' } });
    const [withRes] = toEngineRules(rule({ rewriteResHeaders: res, rewriteMode: 'AUTO' }));
    expect(withRes.rewrite_res_headers).toBe(res);

    // STEPS 模式只跑步骤，不跑 legacy 头配置
    const [stepsOnly] = toEngineRules(rule({ rewriteResHeaders: res, rewriteMode: 'STEPS' }));
    expect(stepsOnly.rewrite_res_headers).toBeUndefined();

    // 空对象不下发
    for (const empty of ['', '{}', '  ', 'null', null]) {
      const [p] = toEngineRules(rule({ rewriteResHeaders: empty as string | null }));
      expect(p.rewrite_res_headers).toBeUndefined();
    }

    // 请求体替换：有值才下发；空串不下发
    const [withBody] = toEngineRules(rule({ rewriteReqBody: '{"replaced":true}', rewriteMode: 'LEGACY' }));
    expect(withBody.rewrite_req_body).toBe('{"replaced":true}');
    const [emptyBody] = toEngineRules(rule({ rewriteReqBody: '' }));
    expect(emptyBody.rewrite_req_body).toBeUndefined();
  });

  it('HEADERS 模式不下发 steps，但下发头改写（v2.0.0-a7 口径不变）', () => {
    const steps = JSON.stringify([{ op: 'setHeader', dir: 'req', name: 'x', value: '1' }]);
    const rw = JSON.stringify({ mode: 'FULL', full: { 'X-A': '1' } });
    const [headersOnly] = toEngineRules(rule({ rewriteSteps: steps, rewriteReqHeaders: rw, rewriteMode: 'HEADERS' }));
    expect(headersOnly.rewrite_steps).toBeUndefined();
    expect(headersOnly.rewrite_req_headers).toBe(rw);

    const [stepsMode] = toEngineRules(rule({ rewriteSteps: steps, rewriteMode: 'STEPS' }));
    expect(stepsMode.rewrite_steps).toBe(steps);
  });

  it('逗号分隔的 method 拆成多条规则', () => {
    const rules = toEngineRules(rule({ matchMethod: 'GET,POST' }));
    expect(rules).toHaveLength(2);
    expect(rules.map((r) => r.match_method)).toEqual(['GET', 'POST']);
    expect(rules[0].id).not.toBe(rules[1].id);
  });

  it('matchMethod 为空回退 *；matchPath 为空回退根路径（不是通配）', () => {
    const rules = toEngineRules(rule({ matchMethod: '', matchPath: '' }));
    expect(rules).toHaveLength(1);
    expect(rules[0].match_method).toBe('*');
    // v2.0.0-a2：空路径 = 根路径。旧实现回退 '*' 会把「只拦根目录」的规则
    // 放大成全站拦截（与 TS common/path.ts 的历史 bug 同型），必须保持 '/'。
    expect(rules[0].match_path).toBe('/');
  });

  it('enabled 状态透传', () => {
    expect(toEngineRules(rule({ enabled: false }))[0].enabled).toBe(false);
  });
});

describe('engine 路径与地址解析', () => {
  it('resolveEngineBin 支持 ENGINE_BIN 覆盖，且优先于候选路径', () => {
    const prev = process.env.ENGINE_BIN;
    try {
      // 用系统里一定存在的可执行文件做 override，验证「存在即采用」
      const fake = '/bin/sh';
      process.env.ENGINE_BIN = fake;
      expect(resolveEngineBin()).toBe(fake);
      // 不存在时回退到候选路径（仓库内有编译好的 engine）
      process.env.ENGINE_BIN = '/nonexistent/engine';
      const fallback = resolveEngineBin();
      expect(fallback === null || existsSync(fallback)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ENGINE_BIN;
      else process.env.ENGINE_BIN = prev;
    }
  });

  it('地址解析补 http 前缀并去尾斜杠', () => {
    const prevL = process.env.ENGINE_LISTEN;
    const prevC = process.env.ENGINE_CONTROL;
    try {
      process.env.ENGINE_LISTEN = '127.0.0.1:18080';
      process.env.ENGINE_CONTROL = 'http://127.0.0.1:19090/';
      expect(dataBaseUrl()).toBe('http://127.0.0.1:18080');
      expect(controlBaseUrl()).toBe('http://127.0.0.1:19090');
    } finally {
      if (prevL === undefined) delete process.env.ENGINE_LISTEN;
      else process.env.ENGINE_LISTEN = prevL;
      if (prevC === undefined) delete process.env.ENGINE_CONTROL;
      else process.env.ENGINE_CONTROL = prevC;
    }
  });
});
