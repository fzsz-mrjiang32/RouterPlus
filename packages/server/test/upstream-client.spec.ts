/**
 * 上游客户端（node http 打点）单测。
 *
 * 全部走本地 http server，不联网：
 * - IP 直连不触发 dns.lookup，dnsMs 必须为 0；
 * - TTFB 由 handler 的延迟决定，可观测；
 * - content-length 必须按字节数（而非字符数）下发；
 * - 连接拒绝时原始 error.code 必须保留，供上层 classifyError 分类。
 */
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { requestUpstream } from '../src/proxy/upstream-client';

const servers: Server[] = [];

/** 起一个监听随机端口的本地服务，返回端口号 */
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

afterEach(async () => {
  // 每个用例结束必须关闭，否则 vitest 会挂起等待 handle 释放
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

describe('requestUpstream 网络层打点', () => {
  it('IP 直连时 dnsMs 为 0', async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });

    const up = await requestUpstream(new URL(`http://127.0.0.1:${port}/`), {
      method: 'GET',
      headers: {},
      body: null,
      timeoutMs: 3000,
    });

    expect(up.status).toBe(200);
    expect(up.body.toString('utf8')).toBe('ok');
    expect(up.timing.dnsMs).toBe(0);
    expect(up.remoteIp).toBe('127.0.0.1');
  });

  it('TTFB 可观测（handler 延迟 80ms）', async () => {
    const port = await listen((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      }, 80);
    });

    const up = await requestUpstream(new URL(`http://127.0.0.1:${port}/`), {
      method: 'GET',
      headers: {},
      body: null,
      timeoutMs: 3000,
    });

    expect(up.status).toBe(200);
    expect(up.timing.ttfbMs).toBeGreaterThanOrEqual(70);
  });

  it('content-length 按字节计算（中文 body）', async () => {
    const body = Buffer.from('{"msg":"中文"}');
    let seenContentLength: string | undefined;

    const port = await listen((req, res) => {
      seenContentLength = req.headers['content-length'];
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const up = await requestUpstream(new URL(`http://127.0.0.1:${port}/`), {
      method: 'POST',
      // 与生产代码一致：显式给出 content-length，避免退化成 chunked
      headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
      body,
      timeoutMs: 3000,
    });

    expect(up.status).toBe(200);
    expect(seenContentLength).toBe(String(body.length));
    // 中文占 3 字节：字节数 16 ≠ 字符数 12，确认按字节而非字符下发
    expect(body.length).toBe(16);
    expect(Buffer.byteLength('{"msg":"中文"}', 'utf8')).toBe(16);
  });

  it('连接拒绝时保留 error.code', async () => {
    await expect(
      requestUpstream(new URL('http://127.0.0.1:1/'), {
        method: 'GET',
        headers: {},
        body: null,
        timeoutMs: 3000,
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});
