import { BadRequestException, Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** 配置文件信封格式（明文 JSON 仅元信息， payload 密文不可读） */
export const CONFIG_ENVELOPE_FORMAT = 'cloudctl-config';
/** 配置 schema 版本；不兼容版本一律 BAD_REQUEST */
export const CONFIG_SCHEMA_VERSION = 1;

/** scrypt 参数：N=2^14, r=8, p=1, keylen=32；参数随信封保存便于日后调参 */
const KDF_N = 16_384;
const KDF_R = 8;
const KDF_P = 1;
const KEY_LEN = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** scrypt maxmem 需 > 128*N*r（16MB），留 4 倍余量；解密时敌方信封参数也受此上限约束 */
const MAX_MEMORY = 64 * 1024 * 1024;

export interface ConfigEnvelope {
  format: string;
  version: number;
  exportedAt: string;
  kdf: {
    name: string;
    N: number;
    r: number;
    p: number;
    keylen: number;
    salt: string;
  };
  cipher: {
    alg: string;
    iv: string;
    authTag: string;
    data: string;
  };
}

function bad(message: string): never {
  throw new BadRequestException({ status: 400, msg: message, data: null });
}

/**
 * 配置导出/恢复的对称加密（node:crypto，零新依赖）。
 *
 * - AES-256-GCM：认证加密，篡改密文/authTag 必然解密失败；
 * - scrypt：口令派生，内存硬函数，参数随信封保存；
 * - 口令只在内存中流转，绝不落库、不进审计、不进 URL；
 * - authTag 校验失败对外统一文案，避免泄露"口令错误"还是"文件被篡改"。
 */
@Injectable()
export class ConfigCryptoService {
  /** 明文对象 → base64 编码的 JSON 信封文本 */
  encrypt(payload: object, passphrase: string): string {
    const pass = this.checkPassphrase(passphrase);
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const key = scryptSync(pass, salt, KEY_LEN, { N: KDF_N, r: KDF_R, p: KDF_P, maxmem: MAX_MEMORY });
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const envelope: ConfigEnvelope = {
      format: CONFIG_ENVELOPE_FORMAT,
      version: CONFIG_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      kdf: {
        name: 'scrypt',
        N: KDF_N,
        r: KDF_R,
        p: KDF_P,
        keylen: KEY_LEN,
        salt: salt.toString('base64'),
      },
      cipher: {
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        authTag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      },
    };
    return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
  }

  /** base64 信封文本 → 明文对象；任何校验失败统一 BAD_REQUEST */
  decrypt(envelopeText: string, passphrase: string): Record<string, unknown> {
    const pass = this.checkPassphrase(passphrase);
    let envelope: ConfigEnvelope;
    try {
      const text = Buffer.from(String(envelopeText ?? '').trim(), 'base64').toString('utf8');
      envelope = JSON.parse(text) as ConfigEnvelope;
    } catch {
      bad('配置文件格式错误');
    }
    if (!envelope || typeof envelope !== 'object') bad('配置文件格式错误');
    if (envelope.format !== CONFIG_ENVELOPE_FORMAT) bad('不是 cloudctl 配置文件');
    if (envelope.version !== CONFIG_SCHEMA_VERSION) bad('配置版本不兼容');
    if (!envelope.kdf || !envelope.cipher) bad('配置文件结构损坏');
    if (envelope.cipher.alg !== 'aes-256-gcm' || envelope.kdf.name !== 'scrypt') bad('不支持的加密算法');

    const n = Number(envelope.kdf.N);
    const r = Number(envelope.kdf.r);
    const p = Number(envelope.kdf.p);
    const keylen = Number(envelope.kdf.keylen);
    // 敌方可以构造超大 KDF 参数做 DoS：先卡上限再派生
    if (!Number.isInteger(n) || n < 2 || n > 65_536 || (n & (n - 1)) !== 0) bad('配置 KDF 参数非法');
    if (!Number.isInteger(r) || r < 1 || r > 32) bad('配置 KDF 参数非法');
    if (!Number.isInteger(p) || p < 1 || p > 16) bad('配置 KDF 参数非法');
    if (keylen !== KEY_LEN) bad('配置 KDF 参数非法');

    const salt = Buffer.from(String(envelope.kdf.salt ?? ''), 'base64');
    const iv = Buffer.from(String(envelope.cipher.iv ?? ''), 'base64');
    const tag = Buffer.from(String(envelope.cipher.authTag ?? ''), 'base64');
    const data = Buffer.from(String(envelope.cipher.data ?? ''), 'base64');
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== TAG_BYTES || data.length === 0) {
      bad('配置文件结构损坏');
    }

    let plain: Buffer;
    try {
      const key = scryptSync(pass, salt, keylen, { N: n, r, p, maxmem: MAX_MEMORY });
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(data), decipher.final()]);
    } catch {
      bad('口令错误或配置内容已被篡改');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plain.toString('utf8'));
    } catch {
      bad('配置内容解析失败');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) bad('配置内容格式错误');
    return parsed as Record<string, unknown>;
  }

  private checkPassphrase(passphrase: string): string {
    if (typeof passphrase !== 'string' || passphrase.length === 0) bad('口令不能为空');
    if (passphrase.length > 256) bad('口令过长（上限 256 字符）');
    return passphrase;
  }
}
