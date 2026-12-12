import { describe, expect, it } from 'vitest';
import { encodeOrigBody } from '../src/traffic/traffic.service';

/**
 * v2.0.0-a3：源站侧 body 编解码约定。
 * - 空体 → null（前端据此隐藏该块，不与客户端侧复用）
 * - 文本 → UTF-8 原文
 * - 二进制（content-type 非文本）→ base64 + `b64:` 前缀
 */
describe('源站侧 body 编码 encodeOrigBody', () => {
  it('空体返回 null', () => {
    expect(encodeOrigBody(null)).toBeNull();
    expect(encodeOrigBody(Buffer.alloc(0))).toBeNull();
    expect(encodeOrigBody(undefined)).toBeNull();
  });

  it('文本体按 UTF-8 存入', () => {
    const out = encodeOrigBody(Buffer.from('{"ok":true}'), { 'content-type': 'application/json' });
    expect(out).toBe('{"ok":true}');
    expect(out?.startsWith('b64:')).toBe(false);
  });

  it('二进制体加 b64: 前缀且可还原', () => {
    const raw = Buffer.from([0x00, 0x01, 0xff, 0x7f]);
    const out = encodeOrigBody(raw, { 'content-type': 'application/octet-stream' });
    expect(out?.startsWith('b64:')).toBe(true);
    const restored = Buffer.from((out ?? '').slice(4), 'base64');
    expect(restored.equals(raw)).toBe(true);
  });

  it('无 content-type 时按 NUL 字节嗅探二进制', () => {
    expect(encodeOrigBody(Buffer.from('hello'))).toBe('hello');
    expect(encodeOrigBody(Buffer.from([0x41, 0x00, 0x42]))?.startsWith('b64:')).toBe(true);
  });
});
