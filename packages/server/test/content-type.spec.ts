import { describe, expect, it } from 'vitest';
import { OCTET_STREAM, extOf, inferContentType, isBinaryType } from '../src/rules/content-type';

describe('extOf', () => {
  it('取小写扩展名并支持路径', () => {
    expect(extOf('a.PNG')).toBe('png');
    expect(extOf('rule-assets/abc123.png')).toBe('png');
    expect(extOf('C:\\tmp\\x.tar.gz')).toBe('gz');
  });

  it('无扩展名 / 隐藏文件 / 以点结尾返回空串', () => {
    expect(extOf('README')).toBe('');
    expect(extOf('.gitignore')).toBe('');
    expect(extOf('trailing.')).toBe('');
    expect(extOf('')).toBe('');
  });
});

describe('inferContentType - 18 项映射', () => {
  const cases: Array<[string, string]> = [
    ['html', 'text/html; charset=utf-8'],
    ['htm', 'text/html; charset=utf-8'],
    ['json', 'application/json; charset=utf-8'],
    ['xml', 'application/xml'],
    ['css', 'text/css; charset=utf-8'],
    ['js', 'application/javascript; charset=utf-8'],
    ['mjs', 'application/javascript; charset=utf-8'],
    ['txt', 'text/plain; charset=utf-8'],
    ['csv', 'text/csv'],
    ['svg', 'image/svg+xml'],
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
    ['ico', 'image/x-icon'],
    ['pdf', 'application/pdf'],
    ['woff2', 'font/woff2'],
    ['woff', 'font/woff'],
    ['ttf', 'font/ttf'],
    ['wasm', 'application/wasm'],
  ];

  for (const [ext, expected] of cases) {
    it(`${ext} → ${expected}`, () => {
      expect(inferContentType(ext)).toBe(expected);
    });
  }

  it('大小写与前导点不敏感', () => {
    expect(inferContentType('PNG')).toBe('image/png');
    expect(inferContentType('.png')).toBe('image/png');
  });

  it('未知扩展名回退 octet-stream', () => {
    expect(inferContentType('exe')).toBe(OCTET_STREAM);
    expect(inferContentType('')).toBe(OCTET_STREAM);
    expect(inferContentType('tar.gz')).toBe(OCTET_STREAM);
  });
});

describe('isBinaryType', () => {
  it('text/* 与 json/xml/js 系视为文本', () => {
    expect(isBinaryType('text/html; charset=utf-8')).toBe(false);
    expect(isBinaryType('text/plain')).toBe(false);
    expect(isBinaryType('application/json; charset=utf-8')).toBe(false);
    expect(isBinaryType('application/problem+json')).toBe(false);
    expect(isBinaryType('application/xml')).toBe(false);
    expect(isBinaryType('image/svg+xml')).toBe(false);
    expect(isBinaryType('application/javascript; charset=utf-8')).toBe(false);
  });

  it('图片 / 字体 / 二进制流视为二进制', () => {
    expect(isBinaryType('image/png')).toBe(true);
    expect(isBinaryType('image/jpeg')).toBe(true);
    expect(isBinaryType('font/woff2')).toBe(true);
    expect(isBinaryType('application/pdf')).toBe(true);
    expect(isBinaryType('application/octet-stream')).toBe(true);
    expect(isBinaryType('application/wasm')).toBe(true);
  });

  it('空 content-type 按二进制处理', () => {
    expect(isBinaryType('')).toBe(true);
  });
});
