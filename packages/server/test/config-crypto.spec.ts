import { describe, expect, it } from 'vitest';
import { ConfigCryptoService, CONFIG_ENVELOPE_FORMAT, CONFIG_SCHEMA_VERSION } from '../src/config/config-crypto.service';

const crypto = new ConfigCryptoService();
const PAYLOAD = {
  version: 1,
  exportedAt: '2026-12-05T00:00:00.000Z',
  config: { upstreamBase: 'https://example.com', otaShareCode: 'SECRET123', consolePort: 0 },
};

function decode(envelopeText: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(envelopeText, 'base64').toString('utf8')) as Record<string, unknown>;
}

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

describe('ConfigCryptoService 加解密往返', () => {
  it('加密后为 base64 信封，携带 format/version/kdf/cipher 元信息', () => {
    const text = crypto.encrypt(PAYLOAD, 'correct horse battery staple');
    const env = decode(text);
    expect(env.format).toBe(CONFIG_ENVELOPE_FORMAT);
    expect(env.version).toBe(CONFIG_SCHEMA_VERSION);
    expect((env.kdf as Record<string, unknown>).name).toBe('scrypt');
    expect((env.cipher as Record<string, unknown>).alg).toBe('aes-256-gcm');
    // 明文敏感项不出现在信封文本里
    expect(text).not.toContain('SECRET123');
    expect(text).not.toContain('https://example.com');
  });

  it('正确口令解密得到完全相同的 payload', () => {
    const text = crypto.encrypt(PAYLOAD, 'passphrase-1');
    expect(crypto.decrypt(text, 'passphrase-1')).toEqual(PAYLOAD);
  });

  it('两次加密同一 payload 因随机 salt/iv 得到不同密文', () => {
    const a = crypto.encrypt(PAYLOAD, 'same-pass');
    const b = crypto.encrypt(PAYLOAD, 'same-pass');
    expect(a).not.toBe(b);
    expect(crypto.decrypt(a, 'same-pass')).toEqual(crypto.decrypt(b, 'same-pass'));
  });
});

describe('ConfigCryptoService 失败路径', () => {
  it('口令错误统一 BAD_REQUEST', () => {
    const text = crypto.encrypt(PAYLOAD, 'right-pass');
    expect(() => crypto.decrypt(text, 'wrong-pass')).toThrow();
  });

  it('篡改密文或 authTag 一律失败', () => {
    const text = crypto.encrypt(PAYLOAD, 'pass');
    const env = decode(text);
    const cipher = env.cipher as Record<string, string>;
    const data = Buffer.from(cipher.data, 'base64');
    data[0] ^= 0xff;
    cipher.data = data.toString('base64');
    expect(() => crypto.decrypt(Buffer.from(JSON.stringify(env), 'utf8').toString('base64'), 'pass')).toThrow();

    const text2 = crypto.encrypt(PAYLOAD, 'pass');
    const env2 = decode(text2);
    const cipher2 = env2.cipher as Record<string, string>;
    const tag = Buffer.from(cipher2.authTag, 'base64');
    tag[0] ^= 0xff;
    cipher2.authTag = tag.toString('base64');
    expect(() => crypto.decrypt(Buffer.from(JSON.stringify(env2), 'utf8').toString('base64'), 'pass')).toThrow();
  });

  it('版本不兼容 / 非 cloudctl 格式 / 损坏信封均拒绝', () => {
    const text = crypto.encrypt(PAYLOAD, 'pass');
    const env = decode(text);
    env.version = 999;
    expectMsg(() => crypto.decrypt(Buffer.from(JSON.stringify(env), 'utf8').toString('base64'), 'pass'), '版本');

    const text2 = crypto.encrypt(PAYLOAD, 'pass');
    const env2 = decode(text2);
    env2.format = 'other-tool';
    expect(() => crypto.decrypt(Buffer.from(JSON.stringify(env2), 'utf8').toString('base64'), 'pass')).toThrow();

    expect(() => crypto.decrypt('not-base64-json', 'pass')).toThrow();
    expectMsg(() => crypto.decrypt(crypto.encrypt(PAYLOAD, 'pass'), ''), '口令');
  });

  it('敌方构造超大 KDF 参数在派生前就被拒绝', () => {
    const text = crypto.encrypt(PAYLOAD, 'pass');
    const env = decode(text);
    (env.kdf as Record<string, unknown>).N = 1 << 30;
    expect(() => crypto.decrypt(Buffer.from(JSON.stringify(env), 'utf8').toString('base64'), 'pass')).toThrow();
  });
});
