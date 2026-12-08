import { Injectable, Logger } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Certificate } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { hostMatches } from './site.service';

export interface TlsPair {
  key: Buffer;
  cert: Buffer;
  expiresAt: Date | null;
}

const SELF_SIGNED_DOMAIN = '_cloudctl_selfsigned';

/** 证书目录：跟数据库放一起，重建库时由 OTA 脚本单独保留 */
export function resolveTlsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'prisma/data/tls'),
    path.resolve(process.cwd(), 'packages/server/prisma/data/tls'),
    path.resolve(__dirname, '..', 'prisma/data/tls'),
    path.resolve(__dirname, '..', '..', 'prisma/data/tls'),
  ];
  const hit = candidates.find((dir) => existsSync(path.resolve(dir, '..')));
  return hit ?? candidates[0];
}

/**
 * TLS 材料管理：证书以 DB 为准（便于 OTA 迁移），自签证书额外落盘便于人工取用。
 * SNI 回调按域名选证书，找不到时退回自签。
 */
@Injectable()
export class TlsService {
  private readonly logger = new Logger(TlsService.name);
  private cache = new Map<string, TlsPair>();
  private cachedAt = 0;
  private static readonly TTL = 5_000;
  private selfSigned: TlsPair | null = null;

  constructor(private readonly prisma: PrismaService) {}

  invalidate(): void {
    this.cachedAt = 0;
    this.cache.clear();
  }

  /** 确保存在一份自签兜底证书（CN=cloudctl），返回其材料 */
  async ensureSelfSigned(): Promise<TlsPair | null> {
    if (this.selfSigned) return this.selfSigned;

    const existing = await this.prisma.certificate.findFirst({ where: { domain: SELF_SIGNED_DOMAIN } });
    if (existing && existing.keyPem && existing.certPem) {
      this.selfSigned = { key: Buffer.from(existing.keyPem), cert: Buffer.from(existing.certPem), expiresAt: existing.expiresAt };
      return this.selfSigned;
    }

    const dir = resolveTlsDir();
    const keyPath = path.join(dir, 'server.key');
    const crtPath = path.join(dir, 'server.crt');

    try {
      if (!(existsSync(keyPath) && existsSync(crtPath))) {
        mkdirSync(dir, { recursive: true });
        execFileSync(
          'openssl',
          ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', crtPath,
           '-days', '3650', '-subj', '/CN=cloudctl',
           '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
          { stdio: 'pipe' },
        );
        this.logger.log(`已生成自签证书 ${crtPath}（10 年有效）`);
      }
      const key = readFileSync(keyPath);
      const cert = readFileSync(crtPath);
      const expiresAt = new Date(Date.now() + 3650 * 86400_000);
      this.selfSigned = { key, cert, expiresAt };
      await this.prisma.certificate.create({
        data: {
          domain: SELF_SIGNED_DOMAIN,
          provider: 'selfsigned',
          status: 'active',
          keyPem: key.toString('utf8'),
          certPem: cert.toString('utf8'),
          expiresAt,
          autoRenew: false,
        },
      });
      return this.selfSigned;
    } catch (e) {
      this.logger.warn(`自签证书生成失败（openssl 不可用？）: ${String(e)}`);
      return null;
    }
  }

  private async loadAll(): Promise<Map<string, TlsPair>> {
    const now = Date.now();
    if (now - this.cachedAt < TlsService.TTL && this.cache.size > 0) return this.cache;

    const rows = await this.prisma.certificate.findMany({ where: { status: 'active' } });
    const map = new Map<string, TlsPair>();
    for (const row of rows) {
      if (!row.keyPem || !row.certPem) {
        // 缺私钥的证书永远无法被 SNI 选中（表现为回落自签），打日志帮运维定位
        this.logger.warn(`证书 ${row.domain}（${row.provider}）缺少私钥或证书体，已跳过：请在证书页重新签发`);
        continue;
      }
      const pair: TlsPair = {
        key: Buffer.from(row.keyPem),
        cert: Buffer.from(row.certPem),
        expiresAt: row.expiresAt,
      };
      // key 用证书 id 存一份，域名再各存一份（多域名证书）
      map.set(`id:${row.id}`, pair);
      for (const name of splitCertNames(row)) map.set(`name:${name}`, pair);
    }
    this.cache = map;
    this.cachedAt = now;
    return map;
  }

  async getByCertId(certId: string | null | undefined): Promise<TlsPair | null> {
    if (!certId) return null;
    const all = await this.loadAll();
    return all.get(`id:${certId}`) ?? null;
  }

  /** 按域名找证书（精确优先，其次通配） */
  async getForDomain(domain: string): Promise<TlsPair | null> {
    const host = domain.trim().toLowerCase();
    if (!host) return null;
    const all = await this.loadAll();
    const exact = all.get(`name:${host}`);
    if (exact) return exact;
    for (const [k, v] of all) {
      if (!k.startsWith('name:')) continue;
      const name = k.slice(5);
      if ((name.startsWith('*.') || name.startsWith('.')) && hostMatches(name, host)) return v;
    }
    return null;
  }

  /** https.createServer 的 SNICallback */
  sniCallback(): (servername: string, cb: (err: Error | null, ctx?: import('node:tls').SecureContext) => void) => void {
    // 延迟 require，避免顶层 import 造成循环
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createSecureContext } = require('node:tls') as typeof import('node:tls');
    return (servername, cb) => {
      void (async () => {
        try {
          const pair = (await this.getForDomain(servername)) ?? (await this.ensureSelfSigned());
          if (!pair) return cb(new Error('no certificate available'));
          cb(null, createSecureContext({ key: pair.key, cert: pair.cert }));
        } catch (e) {
          cb(e as Error);
        }
      })();
    };
  }

  /** 自签：为指定域名现场生成一份并入库 */
  async issueSelfSigned(domain: string, altNames: string[] = []): Promise<Certificate> {
    const dir = resolveTlsDir();
    mkdirSync(dir, { recursive: true });
    const safe = domain.replace(/[^a-z0-9.-]/gi, '_');
    const keyPath = path.join(dir, `${safe}.key`);
    const crtPath = path.join(dir, `${safe}.crt`);
    const san = ['DNS:' + domain, ...altNames.map((n) => 'DNS:' + n)].join(',');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', crtPath,
       '-days', '825', '-subj', `/CN=${domain}`, '-addext', `subjectAltName=${san}`],
      { stdio: 'pipe' },
    );
    const keyPem = readFileSync(keyPath, 'utf8');
    const certPem = readFileSync(crtPath, 'utf8');
    const expiresAt = new Date(Date.now() + 825 * 86400_000);
    const prev = await this.prisma.certificate.findFirst({ where: { domain, provider: 'selfsigned' } });
    const payload = {
      keyPem,
      certPem,
      expiresAt,
      status: 'active',
      altNames: altNames.join(','),
      lastError: null,
    };
    const row = prev
      ? await this.prisma.certificate.update({ where: { id: prev.id }, data: payload })
      : await this.prisma.certificate.create({
          data: { domain, provider: 'selfsigned', challenge: 'none', autoRenew: false, ...payload },
        });
    this.invalidate();
    return row;
  }

  /** 手工上传 PEM */
  async saveManual(domain: string, certPem: string, keyPem: string, altNames: string[] = []): Promise<Certificate> {
    if (!certPem.includes('BEGIN CERTIFICATE')) throw new Error('证书内容不是 PEM 格式');
    if (!keyPem.includes('PRIVATE KEY')) throw new Error('私钥内容不是 PEM 格式');
    const expiresAt = readCertExpiry(certPem);
    const prev = await this.prisma.certificate.findFirst({ where: { domain, provider: 'manual' } });
    const data = {
      domain,
      altNames: altNames.join(','),
      provider: 'manual',
      challenge: 'none',
      status: 'active',
      certPem,
      keyPem,
      expiresAt,
      autoRenew: false,
      lastError: null,
    };
    const row = prev
      ? await this.prisma.certificate.update({ where: { id: prev.id }, data })
      : await this.prisma.certificate.create({ data });
    this.invalidate();
    return row;
  }
}

export function splitCertNames(row: Pick<Certificate, 'domain' | 'altNames'>): string[] {
  return [row.domain, ...String(row.altNames ?? '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== SELF_SIGNED_DOMAIN);
}

/** 从证书 PEM 解析到期时间（不依赖 crypto.X509Certificate 的可用性判断） */
export function readCertExpiry(certPem: string): Date | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { X509Certificate } = require('node:crypto') as typeof import('node:crypto');
    const x509 = new X509Certificate(certPem);
    const d = new Date(x509.validTo);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

export { SELF_SIGNED_DOMAIN };
