import { describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import {
  writeDeny,
  writeRedirect,
  writeMock,
  writeHttpResponse,
  sanitizeUpgradeHeaders,
  parseUpstreamWs,
} from '../src/proxy/ws-proxy';

async function readAll(socket: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of socket) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

describe('WebSocket HTTP 响应构造', () => {
  it('deny 返回 403 + JSON', async () => {
    const s = new PassThrough();
    writeDeny(s);
    const text = await readAll(s);
    expect(text).toContain('HTTP/1.1 403 Forbidden');
    expect(text).toContain('{"msg":"blocked"}');
  });

  it('redirect 返回目标 Location，非法 Location 降级 400', async () => {
    const s1 = new PassThrough();
    writeRedirect(s1, 302, 'wss://new/ws');
    expect(await readAll(s1)).toContain('location: wss://new/ws');

    const s2 = new PassThrough();
    writeRedirect(s2, 301, 'wss://x\r\nInjected: 1');
    expect(await readAll(s2)).toContain('HTTP/1.1 400 Bad Request');
  });

  it('mock 返回自定义状态/头/体', async () => {
    const s = new PassThrough();
    writeMock(s, 503, { 'content-type': 'text/plain', 'x-bad': 'a\r\nb' }, 'busy');
    const text = await readAll(s);
    expect(text).toContain('HTTP/1.1 503 OK');
    expect(text).toContain('busy');
    expect(text).not.toContain('x-bad'); // 注入头被丢弃
  });

  it('头值含 CRLF 一律丢弃，防注入', async () => {
    const s = new PassThrough();
    writeHttpResponse(s, 200, 'OK', { 'x-safe': 'ok', 'x-evil': 'v\r\nInjected: 1' }, 'body');
    const text = await readAll(s);
    expect(text).toContain('x-safe: ok');
    expect(text).not.toContain('x-evil');
  });
});

describe('WebSocket 上游与头处理', () => {
  it('sanitizeUpgradeHeaders 去掉逐跳头，保留 websocket 关键头', () => {
    const clean = sanitizeUpgradeHeaders({
      host: 'example.com',
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'abc',
      'sec-websocket-version': '13',
      authorization: 'Bearer x',
    });
    expect(clean).toHaveProperty('sec-websocket-key', 'abc');
    expect(clean).toHaveProperty('authorization', 'Bearer x');
    expect(clean).toHaveProperty('host', 'example.com');
    expect(clean).not.toHaveProperty('upgrade');
    expect(clean).not.toHaveProperty('connection');
  });

  it('parseUpstreamWs 只接受 ws/wss 绝对地址', () => {
    expect(parseUpstreamWs('wss://up.example.com/ws')?.protocol).toBe('wss:');
    expect(parseUpstreamWs('ws://127.0.0.1:9000')?.protocol).toBe('ws:');
    expect(parseUpstreamWs('http://up.example.com')).toBeNull();
    expect(parseUpstreamWs('not a url')).toBeNull();
  });
});
