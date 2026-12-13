/**
 * forwardToEngine 降级与落库载荷回归（v2.0.0-a5）。
 *
 * 背景（现场事故）：切换 Rust engine 后「TLS 握手正常但全部空响应，且不入库」。
 * 根因链：engine 上游 TLS 失败→502 空 body→forwardToEngine 当 handled=true 回写空响应→
 * 切流点 return 绕过落库。修复：engine 失败带 x-engine-error 头，forwardToEngine 检测后降级；
 * 成功时返回 respHeaders/respBody 供上层补落库。
 *
 * 这里用真实 node http server 起一个假 engine，构造最小 express req/res 双击，
 * 验证这两条不变量——不依赖 Nest 容器，也不碰真实 engine 二进制。
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forwardToEngine } from '../src/engine/engine-forward';

interface EngineBehavior {
  status: number;
  headers: Record<string, string>;
  body: string;
}

let server: Server;
let base: string;
let behavior: EngineBehavior;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(behavior.status, behavior.headers);
    res.end(behavior.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** 最小 express Request：forwardToEngine 只读 method/url/headers */
function fakeReq(): Request {
  return {
    method: 'GET',
    url: '/some/path?q=1',
    headers: { host: 'example.com' },
  } as unknown as Request;
}

/** 最小 express Response：记录 setHeader/end/statusCode 的调用 */
function fakeRes() {
  const calls = { headers: {} as Record<string, string>, body: '' as string, status: 200 };
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(k: string, v: string) {
      calls.headers[k.toLowerCase()] = v;
    },
    end(buf?: Buffer | string) {
      calls.body = buf ? buf.toString() : '';
      calls.writableEnded = true;
    },
    get statusCode() {
      return calls.status;
    },
    set statusCode(v: number) {
      calls.status = v;
    },
  } as unknown as Response;
  return { res, calls };
}

describe('forwardToEngine：失败降级 + 成功落库载荷', () => {
  it('engine 返回 x-engine-error 时 handled=false，且不把空 body 回写客户端', async () => {
    behavior = { status: 502, headers: { 'x-engine-error': '1', 'content-length': '0' }, body: '' };
    const { res, calls } = fakeRes();
    const result = await forwardToEngine(fakeReq(), res, base, Buffer.alloc(0));
    expect(result.handled).toBe(false);
    expect(result.status).toBe(502);
    // 关键：绝不能把 engine 的 502 空响应写给客户端，应留给内核重发
    expect(calls.body).toBe('');
    expect(calls.headers['x-data-plane']).toBeUndefined();
  });

  it('engine 正常响应时 handled=true，并返回响应头/体供上层落库', async () => {
    behavior = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
    };
    const { res, calls } = fakeRes();
    const result = await forwardToEngine(fakeReq(), res, base, Buffer.alloc(0));
    expect(result.handled).toBe(true);
    expect(result.status).toBe(200);
    expect(result.respHeaders?.['content-type']).toBe('application/json');
    expect(result.respBody?.toString()).toBe('{"ok":true}');
    // 响应确实回写给了客户端
    expect(calls.body).toBe('{"ok":true}');
    expect(calls.headers['x-data-plane']).toBe('engine');
  });

  it('engine 返回 nginx no-response(444) 空 body 也照常 handled，不当错误降级', async () => {
    // drop 动作返回 444 空 body，这是 engine 的正常规则产物，不是转发失败
    behavior = { status: 444, headers: {}, body: '' };
    const { res, calls } = fakeRes();
    const result = await forwardToEngine(fakeReq(), res, base, Buffer.alloc(0));
    expect(result.handled).toBe(true);
    expect(result.status).toBe(444);
    expect(calls.body).toBe('');
  });
});
