import { describe, expect, it } from 'vitest';
import { parseOtaFullUrl, toOtaFullUrl } from '../src/config/ota-url';

/** Nest HttpException 用对象构造时 message 是类名，业务文案在 response.msg */
function expectMsg(fn: () => unknown, fragment: string): void {
  try {
    fn();
  } catch (e) {
    const resp = (e as { response?: { msg?: string } }).response;
    expect(resp?.msg ?? '').toContain(fragment);
    return;
  }
  throw new Error(`期望抛出包含「${fragment}」的异常`);
}

describe('parseOtaFullUrl 完整 URL → 两字段', () => {
  it('拆出 base 与 sharecode（仍按两字段存库）', () => {
    expect(parseOtaFullUrl('https://upd.example.com/dist/v1/?sharecode=ABC123')).toEqual({
      baseUrl: 'https://upd.example.com/dist/v1',
      shareCode: 'ABC123',
    });
  });

  it('不带 sharecode 时 shareCode 为空串', () => {
    expect(parseOtaFullUrl('https://upd.example.com/update')).toEqual({
      baseUrl: 'https://upd.example.com/update',
      shareCode: '',
    });
  });

  it('空输入表示关闭在线更新', () => {
    expect(parseOtaFullUrl('')).toEqual({ baseUrl: '', shareCode: '' });
    expect(parseOtaFullUrl('   ')).toEqual({ baseUrl: '', shareCode: '' });
  });

  it('历史两字段兼容：toOtaFullUrl 拼回单输入框内容', () => {
    expect(toOtaFullUrl('https://upd.example.com/dist', 'ABC123')).toBe('https://upd.example.com/dist?sharecode=ABC123');
    expect(toOtaFullUrl('https://upd.example.com/dist', '')).toBe('https://upd.example.com/dist');
    expect(toOtaFullUrl('', 'ABC123')).toBe('');
  });
});

describe('parseOtaFullUrl 非法注入拦截', () => {
  it('只接受 http/https', () => {
    expect(() => parseOtaFullUrl('file:///etc/passwd')).toThrow();
    expect(() => parseOtaFullUrl('javascript:alert(1)')).toThrow();
  });

  it('非 URL 输入拒绝', () => {
    expectMsg(() => parseOtaFullUrl('not a url'), '合法 URL');
  });

  it('只允许 sharecode 一个 query 参数', () => {
    expectMsg(() => parseOtaFullUrl('https://x.com/u?foo=1'), 'sharecode');
    expectMsg(() => parseOtaFullUrl('https://x.com/u?sharecode=a&sharecode=b'), '只能出现一次');
  });

  it('拒绝 # 片段', () => {
    expectMsg(() => parseOtaFullUrl('https://x.com/u?sharecode=a#frag'), '#');
  });

  it('sharecode 中的 shell 元字符在 URL 解码后仍被拒绝', () => {
    for (const evil of [
      'https://x.com/u?sharecode=abc%27%3Brm%20-rf%20/',
      'https://x.com/u?sharecode=abc%26whoami',
      'https://x.com/u?sharecode=%60id%60',
      'https://x.com/u?sharecode=a%24(b)',
    ]) {
      expect(() => parseOtaFullUrl(evil), evil).toThrow();
    }
  });

  it('base 中的 shell 元字符与超长地址拒绝', () => {
    expect(() => parseOtaFullUrl('https://x.com/a%27b')).toThrow();
    expectMsg(() => parseOtaFullUrl('https://x.com/' + 'a'.repeat(400)), '过长');
  });
});
