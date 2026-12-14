import { describe, expect, it } from 'vitest';
import { tokenTransport, type SessionFile } from '../src/session';

const base: SessionFile = {
  base: 'https://s.example.com',
  deviceKey: 'SN123',
  token: 'abc123',
  userId: '42',
  loginAt: '2026-01-01T00:00:00.000Z',
  lastOkAt: '2026-01-01T00:00:00.000Z',
  raw: '{}',
};

describe('tokenTransport：会话 token 传递方式', () => {
  it('登录配置 header + 自定义字段时，后续命令沿用该配置', () => {
    expect(tokenTransport({ ...base, tokenIn: 'header', tokenField: 'x-auth' })).toEqual({
      tokenIn: 'header',
      tokenField: 'x-auth',
    });
  });

  it('登录配置 none 时如实返回 none', () => {
    expect(tokenTransport({ ...base, tokenIn: 'none' }).tokenIn).toBe('none');
  });

  it('旧会话文件未记录传递方式时，兼容兜底为 query/token', () => {
    expect(tokenTransport(base)).toEqual({ tokenIn: 'query', tokenField: 'token' });
  });

  it('只记录 tokenIn 而未记录 tokenField 时，字段名兜底为 token', () => {
    expect(tokenTransport({ ...base, tokenIn: 'header' })).toEqual({
      tokenIn: 'header',
      tokenField: 'token',
    });
  });
});
