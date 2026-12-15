/**
 * v0.11.8 回归测试：安全响应缓存 + 流式透传 + 连接复用。
 *
 * 三个契约：
 * 1. **缓存安全**：带凭证（Authorization / Cookie）或声明 no-store 的请求不进缓存；
 *    响应带 Vary 也不进缓存。旧实现只判「GET + 200 + 无 set-cookie」，
 *    令牌走 header 的接口会被跨用户复用（越权）。
 * 2. **流式透传**：非 JSON 响应边收边发 —— 首块必须远早于响应结束（SSE 可用）；
 *    JSON 仍走缓冲通路（身份补全 / 改写依赖解析后的对象）。
 * 3. **连接复用**：第二次请求命中 keep-alive 池，`reused` 为 true。
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 出口 IP 探测会访问公网（8s 超时），单测里直接短路，避免拖慢或依赖网络
vi.mock('../src/common/egress-ip', () => ({
  detectEgressIp: async () => null,
  resetEgressCache: () => undefined,
}));

import { createProxyMiddleware } from '../src/proxy/proxy.middleware';
import { requestUpstream } from '../src/proxy/upstream-client';
import { isCacheable } from '../src/proxy/response-cache';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        }),
    ),
  );
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('本地 server 未取得端口');
  return addr.port;
}

/** 只提供中间件所需方法的最小假 app（与 early-rules.spec 同风格） */
function makeApp(upstreamBase: string, record = vi.fn(async () => ({ id: 'log-1' }))): unknown {
  const stubs: Record<string, unknown> = {
    RulesService: { matchAll: async () => [] },
    TrafficService: { record },
    AppConfigService: {
      get: async () => ({
        upstreamBase,
        loginExpiredStatus: null,
        loginExpiredMessage: null,
        consolePath: '/_console',
        consoleEnabled: true,
        consolePort: 0,
        defaultProxy: true,
        maskSensitiveBody: false,
        maskSensitiveHeaders: false,
        theme: 'light',
      }),
      dataDir: () => process.env.DATA_DIR ?? '/tmp',
    },
    ProtocolService: {
      successJson: () => '{"status":200,"msg":"ok","data":null}',
      isSessionEndpoint: () => false,
      isStatusEndpoint: () => false,
      isTextualContentType: () => true,
      envelope: { loginExpired: { msg: '登录失效' } },
    },
    SessionsService: {
      touchByIdentity: () => undefined,
      touchByAuthToken: () => undefined,
      upsertActive: async () => undefined,
      findUserNameByAccountKey: async () => null,
      clearAuthToken: async () => 0,
      bindAuthToken: async () => undefined,
    },
    IdentityService: {
      hashToken: () => null,
      resolve: () => null,
      extractUserKey: () => null,
      remember: () => undefined,
    },
    BannedService: { isBanned: async () => false },
    SiteService: { resolve: async () => null },
    IdentityRunnerService: {
      inspect: () => ({}),
      onJsonResponse: () => null,
      loginRecord: () => null,
    },
    IdentityModuleService: { forSite: async () => null },
    BannedIpService: {
      banEntry: async () => null,
      isBanned: async () => false,
    },
    UserGroupService: { groupOfDevice: async () => null },
    AssetService: {
      read: () => {
        throw new Error('no asset');
      },
    },
    RuleStatsService: {
      recordMatch: () => undefined,
      recordExec: () => undefined,
    },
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

/** 发一次请求到代理，返回响应头 + 完整 body + 首块到达耗时 */
function fetchViaProxy(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, unknown>;
  body: string;
  firstChunkMs: number;
  totalMs: number;
}> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let firstChunkMs = -1;
    const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => {
        if (firstChunkMs < 0) firstChunkMs = Date.now() - t0;
        chunks.push(c);
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers as Record<string, unknown>,
          body: Buffer.concat(chunks).toString('utf8'),
          firstChunkMs,
          totalMs: Date.now() - t0,
        }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('响应缓存安全（fix/safe-response-cache）', () => {
  it('无凭证的匿名 GET 200 仍可缓存（保持原有能力）', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'application/json' })).toBe(true);
  });

  it('请求带 Authorization 时不缓存（避免跨用户串号）', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'application/json' }, { authorization: 'Bearer abc' })).toBe(
      false,
    );
  });

  it('请求带 Cookie 时不缓存', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'application/json' }, { cookie: 'sid=1' })).toBe(false);
  });

  it('请求声明 no-store / no-cache / Pragma: no-cache 时不缓存', () => {
    const h = { 'content-type': 'application/json' };
    expect(isCacheable('GET', 200, h, { 'cache-control': 'no-store' })).toBe(false);
    expect(isCacheable('GET', 200, h, { 'cache-control': 'max-age=0, no-cache' })).toBe(false);
    expect(isCacheable('GET', 200, h, { pragma: 'no-cache' })).toBe(false);
  });

  it('响应带 Vary 时不缓存（变体无法安全共用）', () => {
    expect(
      isCacheable('GET', 200, {
        'content-type': 'application/json',
        vary: 'Accept-Encoding',
      }),
    ).toBe(false);
  });

  it('空 Authorization（仅空白）视为无凭证', () => {
    expect(isCacheable('GET', 200, { 'content-type': 'application/json' }, { authorization: '   ' })).toBe(true);
  });
});

describe('流式透传（v0.11.8）', () => {
  it('SSE 响应边收边发：首块远早于响应结束', async () => {
    const upPort = await listen((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      res.write('data: first\n\n');
      setTimeout(() => {
        res.write('data: second\n\n');
        res.end();
      }, 150);
    });
    const proxyPort = await listen(createProxyMiddleware(makeApp(`http://127.0.0.1:${upPort}`) as never) as never);

    const got = await fetchViaProxy(proxyPort, '/stream');
    expect(got.status).toBe(200);
    // 流式通路标记
    expect(got.headers['x-proxy-mode']).toBe('stream');
    // 首块必须在第二帧之前到达（否则说明整包缓冲后才发）。
    // 用「首块与结束的时间差」判断，而不是绝对毫秒阈值：后者在 CI 负载高时会误报。
    expect(got.totalMs - got.firstChunkMs).toBeGreaterThanOrEqual(60);
    expect(got.totalMs).toBeGreaterThanOrEqual(140);
    expect(got.body).toBe('data: first\n\ndata: second\n\n');
  });

  it('大块非 JSON 响应完整透传（不被 512KB 缓存上限或缓冲路径改写）', async () => {
    const payload = 'x'.repeat(600 * 1024);
    const upPort = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(payload);
    });
    const proxyPort = await listen(createProxyMiddleware(makeApp(`http://127.0.0.1:${upPort}`) as never) as never);

    const got = await fetchViaProxy(proxyPort, '/big.bin');
    expect(got.headers['x-proxy-mode']).toBe('stream');
    expect(got.body.length).toBe(payload.length);
  });

  it('JSON 响应仍走缓冲通路（身份补全与改写依赖解析后的对象）', async () => {
    const upPort = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":200,"msg":"ok","data":{"userToken":"t"}}');
    });
    const proxyPort = await listen(createProxyMiddleware(makeApp(`http://127.0.0.1:${upPort}`) as never) as never);

    const got = await fetchViaProxy(proxyPort, '/user/user/login');
    expect(got.headers['x-proxy-mode']).toBeUndefined();
    expect(got.body).toBe('{"status":200,"msg":"ok","data":{"userToken":"t"}}');
  });
});

describe('上游连接复用（v0.11.8）', () => {
  it('第二次请求命中 keep-alive 池，reused 为 true 且握手计时为 0', async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });

    const opts = { method: 'GET', headers: {}, body: null, timeoutMs: 3000 };
    const first = await requestUpstream(new URL(`http://127.0.0.1:${port}/`), opts);
    const second = await requestUpstream(new URL(`http://127.0.0.1:${port}/`), opts);

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    // 复用连接不触发 lookup/connect/secureConnect，三列为 0（由 reused 标记说明原因）
    expect(second.timing.dnsMs).toBe(0);
    expect(second.timing.tcpMs).toBe(0);
    expect(second.body.toString('utf8')).toBe('ok');
  });
});
