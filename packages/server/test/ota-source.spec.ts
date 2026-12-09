import { describe, expect, it } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync, sign as signData } from 'node:crypto';
import { normalizeOtaBaseUrl, normalizeOtaShareCode } from '../src/config/app-config.service';
import {
  DEFAULT_OTA_SIGN_PUBKEY_B64,
  buildManifestStringToSign,
  buildOtaWrapperScript,
  verifyManifestSignature,
} from '../src/ota/ota.controller';

describe('normalizeOtaBaseUrl', () => {
  it('空输入表示关闭在线更新', () => {
    expect(normalizeOtaBaseUrl('')).toBe('');
    expect(normalizeOtaBaseUrl('   ')).toBe('');
    expect(normalizeOtaBaseUrl(null)).toBe('');
    expect(normalizeOtaBaseUrl(undefined)).toBe('');
  });

  it('保留协议、主机与子路径，去掉尾部斜杠', () => {
    expect(normalizeOtaBaseUrl('https://upd.example.com/dist/v1/')).toBe('https://upd.example.com/dist/v1');
    expect(normalizeOtaBaseUrl('http://10.0.0.2:9000')).toBe('http://10.0.0.2:9000');
  });

  it('丢掉 query 与 hash（分享码单独存，避免两处不一致）', () => {
    expect(normalizeOtaBaseUrl('https://upd.example.com/x?sharecode=abc#frag')).toBe('https://upd.example.com/x');
  });

  it('拒绝非 http/https 协议', () => {
    expect(() => normalizeOtaBaseUrl('file:///etc/passwd')).toThrow(/http/);
    expect(() => normalizeOtaBaseUrl('ftp://x.com')).toThrow(/http/);
    expect(() => normalizeOtaBaseUrl('javascript:alert(1)')).toThrow();
  });

  it('拒绝不是 URL 的输入', () => {
    expect(() => normalizeOtaBaseUrl('not a url')).toThrow(/合法 URL/);
  });

  // 这个值会被拼进一段 bash 脚本，所以 shell 元字符必须在入口就被挡掉，
  // 而不是依赖脚本里那对单引号兜底。
  it('拒绝 shell 元字符（命令分隔 / 替换 / 引用）', () => {
    for (const evil of [
      'https://evil.com/;rm -rf /',
      'https://evil.com/`id`',
      'https://evil.com/$(whoami)',
      "https://evil.com/a'b",
      'https://evil.com/a"b',
      'https://evil.com/a|b',
      'https://evil.com/a&b',
      'https://evil.com/a>b',
      'https://evil.com/%2e%2e%2f',
    ]) {
      expect(() => normalizeOtaBaseUrl(evil), evil).toThrow();
    }
  });

  // WHATWG URL 解析会静默剔除 tab / 换行，所以换行进不来 —— 断言「被去掉」而不是「被拒绝」
  it('换行与制表符被 URL 解析器剔除，不会残留到脚本里', () => {
    expect(normalizeOtaBaseUrl('https://evil.com/a\nb')).toBe('https://evil.com/ab');
    expect(normalizeOtaBaseUrl('https://evil.com/a\tb')).toBe('https://evil.com/ab');
  });

  it('拒绝超长地址', () => {
    expect(() => normalizeOtaBaseUrl('https://x.com/' + 'a'.repeat(400))).toThrow(/过长/);
  });
});

describe('normalizeOtaShareCode', () => {
  it('空值允许（= 不带 sharecode 参数）', () => {
    expect(normalizeOtaShareCode('')).toBe('');
    expect(normalizeOtaShareCode(undefined)).toBe('');
  });

  it('容忍用户把 sharecode= 前缀一起粘进来', () => {
    expect(normalizeOtaShareCode('sharecode=ABC123')).toBe('ABC123');
    expect(normalizeOtaShareCode('ABC-123_xyz')).toBe('ABC-123_xyz');
  });

  it('拒绝非 URL-safe 字符', () => {
    expect(() => normalizeOtaShareCode('abc&def=1')).toThrow();
    expect(() => normalizeOtaShareCode("a'b")).toThrow();
    expect(() => normalizeOtaShareCode('a b')).toThrow();
    expect(() => normalizeOtaShareCode('a'.repeat(200))).toThrow();
  });
});

describe('buildOtaWrapperScript / manifest 签名', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const manifest = {
    version: '0.7.6',
    generatedAt: '2026-12-05T12:00:00.000Z',
    files: {
      'update.sh': createHash('sha256').update('echo hi').digest('hex'),
      'project.b64': createHash('sha256').update('Zm9v').digest('hex'),
    },
    signature: '',
  };

  function sign(m: { version: string; generatedAt: string; files: Record<string, string> }): string {
    // ed25519：算法传 null（纯 EdDSA）
    const sig = signData(null, Buffer.from(buildManifestStringToSign(m), 'utf8'), privateKey);
    return sig.toString('base64');
  }

  it('正确签名可验过，篡改任一字段即失败', () => {
    const signed = { ...manifest, signature: sign(manifest) };
    expect(verifyManifestSignature(signed, pubPem)).toBe(true);

    const tampered = { ...signed, version: '9.9.9' };
    expect(verifyManifestSignature(tampered, pubPem)).toBe(false);

    const tamperedFiles = { ...signed, files: { ...signed.files, 'update.sh': '0'.repeat(64) } };
    expect(verifyManifestSignature(tamperedFiles, pubPem)).toBe(false);
  });

  it('base64 裸公钥与 PEM 均可验签；错误公钥验不过', () => {
    const signed = { ...manifest, signature: sign(manifest) };
    const b64 = pubPem.replace(/-----[A-Z ]*-----|\n/g, '');
    expect(verifyManifestSignature(signed, b64)).toBe(true);
    const other = generateKeyPairSync('ed25519');
    const otherPem = other.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyManifestSignature(signed, otherPem)).toBe(false);
  });

  it('包装脚本：project sha 与版本通过环境变量传给 update.sh，update.sh 不需要可执行位', () => {
    const script = buildOtaWrapperScript('/data/ota/update-1.sh', '/var/log/cloudctl-ota.log', manifest.files['project.b64'], manifest.version);
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('/var/log/cloudctl-ota.log');
    expect(script).toContain(`OTA_PROJECT_SHA256='${manifest.files['project.b64']}'`);
    expect(script).toContain(`bash '/data/ota/update-1.sh'`);
    expect(script).not.toContain('/tmp/');
    // 不再把更新源写死在源码里
    expect(script).not.toContain('a1662ff231508e89b');
    expect(script).not.toContain('IQFSRUZ6T3');
  });
});

describe('OTA 公钥环（v0.9.7 密钥轮换）', () => {
  it('内嵌默认公钥是逗号分隔的三把，且都能解析（v0.11.1 起含新发布密钥）', () => {
    const keys = DEFAULT_OTA_SIGN_PUBKEY_B64.split(',').map((k) => k.trim());
    expect(keys.length).toBe(3);
    for (const k of keys) {
      expect(() => createPublicKey(`-----BEGIN PUBLIC KEY-----\n${k}\n-----END PUBLIC KEY-----`)).not.toThrow();
    }
  });

  it('任一把钥匙验过即通过（换密钥期间新旧实例都能验）', () => {
    const pair = generateKeyPairSync('ed25519');
    const b64 = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const files = { 'update.sh': 'a'.repeat(64), 'project.b64': 'b'.repeat(64) };
    const generatedAt = new Date().toISOString();
    const payload = buildManifestStringToSign({ version: '1.0.0', generatedAt, files });
    const manifest = {
      version: '1.0.0',
      generatedAt,
      files,
      signature: signData(null, Buffer.from(payload, 'utf8'), pair.privateKey).toString('base64'),
    };

    const legacy = DEFAULT_OTA_SIGN_PUBKEY_B64.split(',')[0].trim();
    expect(verifyManifestSignature(manifest, legacy)).toBe(false);
    expect(verifyManifestSignature(manifest, b64)).toBe(true);
  });
});
