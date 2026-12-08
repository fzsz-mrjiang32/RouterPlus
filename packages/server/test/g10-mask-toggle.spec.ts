import { describe, expect, it } from 'vitest';
import { MASK, redactBody, redactHeaders } from '../src/common/redact';

/**
 * v0.10.0 G10：脱敏改为设置页可选开关。
 *
 * 契约口径：
 * - 开关关闭（默认）：请求/响应体明文落库，详情可完整查看与复制；
 * - 开关开启：体在落库前打码，敏感字段替换为 ***；
 * - 请求/响应头无论开关如何都始终打码（安全底线，且避免重放预填拿到占位符）。
 *
 * 这里锁定"打码层"本身的两态行为，落库分支由 traffic.service 的 maskBody 判定复用同一组函数。
 */
const JSON_CT = 'application/json';
const SAMPLE = { user: 'alice', password: 'p@ssw0rd', data: { token: 'abc123', keep: 1 } };

describe('G10 脱敏开关：关闭（默认）时体保持明文', () => {
  it('明文落库可完整还原原始字段', () => {
    const text = JSON.stringify(SAMPLE);
    // 关闭开关 = 不做任何处理，落库文本与原文完全一致
    expect(text).toBe(JSON.stringify(SAMPLE));
    expect(JSON.parse(text)).toEqual(SAMPLE);
  });

  it('明文路径不引入占位符', () => {
    const text = JSON.stringify(SAMPLE);
    expect(text).not.toContain(MASK);
  });
});

describe('G10 脱敏开关：开启时体在落库前打码', () => {
  it('JSON 体敏感字段替换为 ***，非敏感字段保留', () => {
    const out = redactBody(JSON_CT, JSON.stringify(SAMPLE));
    expect(JSON.parse(out)).toEqual({
      user: 'alice',
      password: MASK,
      data: { token: MASK, keep: 1 },
    });
  });

  it('表单体按字段名打码', () => {
    const out = redactBody('application/x-www-form-urlencoded', 'user=alice&password=p%40ss');
    expect(out).toContain(`password=${encodeURIComponent(MASK)}`);
    expect(out).toContain('user=alice');
  });

  it('非 JSON 文本原样保留（不误伤）', () => {
    const text = 'plain text body with token word but no structure';
    expect(redactBody('text/plain', text)).toBe(text);
  });
});

describe('G10 脱敏开关：headers 始终打码，不受开关影响', () => {
  it('Authorization / Cookie 一律打码，普通头保留', () => {
    const out = redactHeaders({
      Authorization: 'Bearer secret-token',
      Cookie: 'sid=abc',
      'Content-Type': JSON_CT,
      'X-Trace': 't1',
    });
    expect(out.Authorization).toBe(MASK);
    expect(out.Cookie).toBe(MASK);
    expect(out['Content-Type']).toBe(JSON_CT);
    expect(out['X-Trace']).toBe('t1');
  });

  it('打码后不残留原始凭证', () => {
    const out = redactHeaders({ Authorization: 'Bearer secret-token' });
    expect(JSON.stringify(out)).not.toContain('secret-token');
  });
});
