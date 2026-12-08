import { describe, expect, it } from 'vitest';
import { decodeStoredBody, encodeStoredBody, looksBinary } from '../src/common/body';

const isTextual = (ct: string): boolean => /json|text/.test(ct);

describe('二进制入库与还原', () => {
  it('二进制以 base64 存储，还原后字节数与原始一致', () => {
    const original = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47]);
    const { stored, truncated } = encodeStoredBody(original, true, 1024 * 1024);

    expect(truncated).toBe(false);
    expect(stored).toMatch(/^[A-Za-z0-9+/=]+$/);

    const restored = decodeStoredBody(stored, true);
    expect(restored.length).toBe(original.length);
    expect(restored.equals(original)).toBe(true);
  });

  it('文本按 utf8 原样存储与还原', () => {
    const text = Buffer.from('{"status":200,"msg":"成功"}', 'utf8');
    const { stored } = encodeStoredBody(text, false, 1024);
    expect(stored).toBe('{"status":200,"msg":"成功"}');
    expect(decodeStoredBody(stored, false).toString('utf8')).toBe('{"status":200,"msg":"成功"}');
  });

  it('超过上限时截断并标记', () => {
    const big = Buffer.alloc(64, 0x41);
    const { stored, truncated } = encodeStoredBody(big, false, 16);
    expect(truncated).toBe(true);
    expect(stored.length).toBe(16);
  });

  it('content-type 判定：图片=二进制，JSON=文本', () => {
    const png = Buffer.from([0x89, 0x50]);
    expect(looksBinary('image/png', png, isTextual)).toBe(true);
    expect(looksBinary('application/json', png, isTextual)).toBe(false);
    expect(looksBinary(null, Buffer.from([0x00, 0x01]), isTextual)).toBe(true);
    expect(looksBinary(null, Buffer.from('abc'), isTextual)).toBe(false);
  });
});
