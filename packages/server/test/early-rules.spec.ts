import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { createProxyMiddleware, sanitizeRedirectTarget } from '../src/proxy/proxy.middleware';
import { AssetService } from '../src/rules/asset.service';

/**
 * 早退动作（drop / redirect / block / mock-file）的集成级单测：
 * 用鸭子类型的 app + req/res 直接跑真实中间件，验证
 * 1) 动作优先级与响应形态；
 * 2) drop 之后即便落库失败，handler 也不抛（进程不崩）；
 * 3) 条件 DSL 不命中时降级为透传。
 */

interface FakeRule {
  id: string;
  action: string;
  condition: string;
  dropMode?: string;
  redirectTo?: string | null;
  redirectStatus?: number;
  overrideStatus?: number | null;
  mockStatus?: number | null;
  mockBody?: string | null;
  responseFile?: string | null;
  responseFileType?: string | null;
  smartContentType?: boolean;
  delayMs?: number | null;
}

function makeRule(overrides: Partial<FakeRule> = {}): FakeRule {
  return {
    id: 'rule-1',
    action: 'mock',
    condition: '',
    dropMode: 'silent',
    redirectTo: null,
    redirectStatus: 302,
    overrideStatus: null,
    mockStatus: null,
    mockBody: null,
    responseFile: null,
    responseFileType: null,
    smartContentType: true,
    delayMs: null,
    ...overrides,
  };
}

function makeReq(method: string, url: string, headers: Record<string, string> = {}): unknown {
  const socket = {
    localPort: 18080,
    encrypted: false,
    destroyed: false,
    reset: false,
    destroy(): void {
      (socket as { destroyed: boolean }).destroyed = true;
    },
    resetAndDestroy(): unknown {
      (socket as { reset: boolean; destroyed: boolean }).reset = true;
      (socket as { destroyed: boolean }).destroyed = true;
      return socket;
    },
  };
  return {
    method,
    url,
    headers,
    socket,
    // readBody 用 for await 读请求体；空体直接结束
    [Symbol.asyncIterator]: async function* emptyBody(): AsyncGenerator<never> {
      /* 无请求体 */
    },
  };
}

interface FakeRes {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: Buffer | null;
  ended: boolean;
  setHeader(name: string, value: string | string[]): void;
  end(chunk?: unknown): void;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      res.ended = true;
      res.body =
        chunk === undefined
          ? Buffer.alloc(0)
          : Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(String(chunk), 'utf8');
    },
  };
  return res;
}

/** 一个只提供中间件需要的方法的假 app；按注册 token 的类名分发 */
function makeApp(rules: FakeRule[], assets: AssetService, record: (input: unknown) => Promise<unknown>): unknown {
  const stubs: Record<string, unknown> = {
    RulesService: { matchAll: async () => rules },
    TrafficService: { record },
    AppConfigService: {
      get: async () => ({
        upstreamBase: 'http://127.0.0.1:9',
        loginExpiredStatus: null,
        loginExpiredMessage: null,
        consolePath: '/_console',
        consoleEnabled: true,
        consolePort: 0,
        defaultProxy: true,
        theme: 'light',
      }),
      dataDir: () => process.env.DATA_DIR ?? os.tmpdir(),
    },
    ProtocolService: {
      successJson: () => '{"status":200,"msg":"ok","data":null}',
      isSessionEndpoint: () => false,
      isTextualContentType: () => true,
      envelope: { loginExpired: { msg: '登录失效' } },
    },
    SessionsService: { touchByIdentity: () => undefined, touchByDevice: () => undefined, upsertActive: async () => undefined },
    IdentityService: {
      hashToken: () => null,
      resolve: () => null,
      extractUserKey: () => null,
      remember: () => undefined,
    },
    BannedService: { isBanned: async () => false },
    SiteService: { resolve: async () => null },
    IdentityRunnerService: { inspect: () => ({}), onJsonResponse: () => null, loginRecord: () => null },
    IdentityModuleService: { forSite: async () => null },
    PluginService: { isEnabled: async () => false },
    BannedIpService: { isBanned: async () => false },
    UserGroupService: { groupOfDevice: async () => null },
    AssetService: assets,
    // v0.9.0：规则统计内存计数与 deviceId 绑定（均为 fire-and-forget，代理链路不依赖其结果）
    RuleStatsService: { recordMatch: () => undefined, recordExec: () => undefined },
    DeviceIdentityService: { observe: async () => undefined },
  };
  return {
    get(token: { name: string }) {
      const found = stubs[token.name];
      if (!found) throw new Error(`测试未提供 ${token.name}`);
      return found;
    },
  };
}

let workDir = '';
let assets: AssetService;
const originalDataDir = process.env.DATA_DIR;

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), 'rpplus-early-'));
  process.env.DATA_DIR = workDir;
  assets = new AssetService();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  rmSync(workDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 跑一次请求，返回 { res, record } */
async function run(
  rules: FakeRule[],
  method = 'GET',
  url = '/user/getUserStatus',
  recordImpl?: (input: unknown) => Promise<unknown>,
): Promise<{ res: FakeRes; req: { socket: { destroyed: boolean; reset: boolean } }; record: ReturnType<typeof vi.fn> }> {
  const record = vi.fn(recordImpl ?? (async () => ({ id: 'log-1' })));
  const app = makeApp(rules, assets, record);
  const handler = createProxyMiddleware(app as unknown as INestApplication);
  const req = makeReq(method, url) as { socket: { destroyed: boolean; reset: boolean } };
  const res = makeRes();
  await handler(req as never, res as never, (() => undefined) as never);
  return { res, req, record };
}

describe('sanitizeRedirectTarget', () => {
  it('接受 http/https 绝对地址与站内相对路径', () => {
    expect(sanitizeRedirectTarget('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(sanitizeRedirectTarget('http://example.com')).toBe('http://example.com/');
    expect(sanitizeRedirectTarget('/login')).toBe('/login');
  });

  it('拒绝伪协议 / 协议相对 / 反斜杠 / 换行', () => {
    expect(sanitizeRedirectTarget('javascript:alert(1)')).toBeNull();
    expect(sanitizeRedirectTarget('//evil.com/x')).toBeNull();
    expect(sanitizeRedirectTarget('/a\\b')).toBeNull();
    expect(sanitizeRedirectTarget('/ok\r\nSet-Cookie: x=1')).toBeNull();
    expect(sanitizeRedirectTarget('ftp://example.com/a')).toBeNull();
    expect(sanitizeRedirectTarget('')).toBeNull();
    expect(sanitizeRedirectTarget(`https://example.com/${'a'.repeat(2100)}`)).toBeNull();
  });
});

describe('drop', () => {
  it('silent：保持连接不响应（黑洞），不写响应，落库 status=999（丢弃约定码）/ errorType=dropped', async () => {
    const { res, req, record } = await run([makeRule({ action: 'drop', dropMode: 'silent' })]);
    // 第6条：silent 改为真正「不响应」——连接保持打开，不主动 destroy、不回 RST
    expect(req.socket.destroyed).toBe(false);
    expect(req.socket.reset).toBe(false);
    expect(res.ended).toBe(false);
    expect(record).toHaveBeenCalledTimes(1);
    const input = record.mock.calls[0][0] as { status: number; errorType: string; note: string };
    expect(input.status).toBe(999);
    expect(input.errorType).toBe('dropped');
    expect(input.note).toBe('drop:rule-1');
  });

  it('reset：走 RST 复位（resetAndDestroy）', async () => {
    const { req } = await run([makeRule({ action: 'drop', dropMode: 'reset' })]);
    expect(req.socket.reset).toBe(true);
  });

  it('落库失败被 catch 掉：drop 之后进程不崩、handler 正常返回', async () => {
    const record = vi.fn(async () => {
      throw new Error('sqlite is locked');
    });
    const app = makeApp([makeRule({ action: 'drop' })], assets, record);
    const handler = createProxyMiddleware(app as unknown as INestApplication);
    const req = makeReq('GET', '/x');
    const res = makeRes();
    await expect(handler(req as never, res as never, (() => undefined) as never)).resolves.toBeUndefined();
    expect(record).toHaveBeenCalledTimes(1);
    expect(res.ended).toBe(false);
  });
});

describe('redirect', () => {
  it('默认 302 + location', async () => {
    const { res, record } = await run([
      makeRule({ action: 'redirect', redirectTo: 'https://example.com/login' }),
    ]);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('https://example.com/login');
    expect(res.ended).toBe(true);
    expect((record.mock.calls[0][0] as { status: number }).status).toBe(302);
  });

  it('只允许 301/302/307/308，其余落 302', async () => {
    const { res } = await run([makeRule({ action: 'redirect', redirectTo: '/a', redirectStatus: 200 })]);
    expect(res.statusCode).toBe(302);
    const ok = await run([makeRule({ action: 'redirect', redirectTo: '/a', redirectStatus: 308 })]);
    expect(ok.res.statusCode).toBe(308);
  });

  it('非法目标降级 502 + redirect_invalid', async () => {
    const { res, record } = await run([
      makeRule({ action: 'redirect', redirectTo: 'javascript:alert(1)' }),
    ]);
    expect(res.statusCode).toBe(502);
    expect(res.headers.location).toBeUndefined();
    expect((record.mock.calls[0][0] as { errorType: string }).errorType).toBe('redirect_invalid');
  });

  it('支持 {{var}} 模板，空值即非法目标', async () => {
    const { res } = await run([makeRule({ action: 'redirect', redirectTo: 'https://example.com{{path}}' })]);
    expect(res.headers.location).toBe('https://example.comuser/getUserStatus');
  });
});

describe('block', () => {
  it('403 + Blocked', async () => {
    const { res, record } = await run([makeRule({ action: 'block' })]);
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.body?.toString('utf8')).toBe('Blocked');
    expect((record.mock.calls[0][0] as { status: number }).status).toBe(403);
  });
});

describe('动作优先级', () => {
  it('drop 高于 mock / redirect / block', async () => {
    const { res, req, record } = await run([
      makeRule({ id: 'm', action: 'mock' }),
      makeRule({ id: 'r', action: 'redirect', redirectTo: '/a' }),
      makeRule({ id: 'b', action: 'block' }),
      makeRule({ id: 'd', action: 'drop' }),
    ]);
    expect(req.socket.destroyed).toBe(false);
    expect(res.ended).toBe(false);
    expect((record.mock.calls[0][0] as { note: string }).note).toBe('drop:d');
  });

  it('redirect 高于 block / mock', async () => {
    const { res } = await run([
      makeRule({ action: 'mock' }),
      makeRule({ action: 'block' }),
      makeRule({ action: 'redirect', redirectTo: '/a' }),
    ]);
    expect(res.statusCode).toBe(302);
  });

  it('block 高于 mock', async () => {
    const { res } = await run([makeRule({ action: 'mock' }), makeRule({ action: 'block' })]);
    expect(res.statusCode).toBe(403);
  });
});

describe('mock', () => {
  it('mockStatus 为 null 时回落到 overrideStatus，再回落到 200', async () => {
    const withOverride = await run([makeRule({ action: 'mock', mockBody: '{"a":1}', overrideStatus: 418 })]);
    expect(withOverride.res.statusCode).toBe(418);

    const plain = await run([makeRule({ action: 'mock', mockBody: '{"a":1}' })]);
    expect(plain.res.statusCode).toBe(200);
    expect(plain.res.headers['content-type']).toBe('application/json; charset=utf-8');

    // mockStatus 显式设了就压过 overrideStatus
    const explicit = await run([
      makeRule({ action: 'mock', mockBody: '{"a":1}', mockStatus: 201, overrideStatus: 418 }),
    ]);
    expect(explicit.res.statusCode).toBe(201);
  });

  it('响应文件：按扩展名推断 content-type 并回二进制内容', async () => {
    const saved = await assets.save('page.html', Buffer.from('<h1>hi</h1>', 'utf8').toString('base64'));
    const { res, record } = await run([makeRule({ action: 'mock', responseFile: saved.name })]);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.body?.toString('utf8')).toBe('<h1>hi</h1>');
    expect((record.mock.calls[0][0] as { note: string }).note).toBe(`mock-file:${saved.name}`);
  });

  it('smartContentType=false 时用声明的 responseFileType', async () => {
    const saved = await assets.save('blob.bin.txt', Buffer.from('x', 'utf8').toString('base64'));
    const { res } = await run([
      makeRule({
        action: 'mock',
        responseFile: saved.name,
        smartContentType: false,
        responseFileType: 'application/vnd.demo',
      }),
    ]);
    expect(res.headers['content-type']).toBe('application/vnd.demo');
  });

  it('响应文件缺失时退回 mockBody', async () => {
    const { res } = await run([
      makeRule({ action: 'mock', responseFile: 'c'.concat('a'.repeat(24), '.png'), mockBody: '{"fallback":true}' }),
    ]);
    expect(res.body?.toString('utf8')).toBe('{"fallback":true}');
  });
});

describe('条件 DSL 在代理层的判定', () => {
  it('条件不命中时不做 drop，降级透传（上游不可达 → 502）', async () => {
    const { req, res } = await run([
      makeRule({
        action: 'drop',
        condition: '{"op":"pred","field":"method","cmp":"eq","value":"POST"}',
      }),
    ]);
    expect(req.socket.destroyed).toBe(false);
    expect(res.statusCode).toBe(502);
  });

  it('条件命中时照常执行动作', async () => {
    const { req } = await run([
      makeRule({
        action: 'drop',
        condition: '{"op":"pred","field":"method","cmp":"eq","value":"GET"}',
      }),
    ]);
    expect(req.socket.destroyed).toBe(false);
  });

  it('条件写坏（非法 JSON）按恒真处理，不会断流', async () => {
    const { req } = await run([makeRule({ action: 'drop', condition: '{oops' })]);
    expect(req.socket.destroyed).toBe(false);
  });

  it('响应期条件在请求期不参与判定，动作不会被误杀', async () => {
    // status 属响应期字段：作为 drop 的条件时请求期直接跳过该规则 → 透传
    const { req, res } = await run([
      makeRule({ action: 'drop', condition: '{"op":"pred","field":"status","cmp":"eq","value":0}' }),
    ]);
    expect(req.socket.destroyed).toBe(false);
    expect(res.statusCode).toBe(502);
  });
});
