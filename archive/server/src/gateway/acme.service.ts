import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import type { Certificate, DnsAccount } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CloudflareService } from './cloudflare.service';
import { readCertExpiry, resolveTlsDir, TlsService } from './tls.service';

interface AcmeModule {
  Client: new (opts: { directoryUrl: string; accountKey: string }) => {
    createAccount: (data: Record<string, unknown>) => Promise<unknown>;
    auto: (opts: Record<string, unknown>) => Promise<string>;
  };
  crypto: {
    createPrivateKey: () => Promise<string | Buffer>;
    /** 第二个参数是预生成的私钥 PEM（用来控制 ec / rsa） */
    createCsr: (
      opts: Record<string, unknown>,
      keyPem?: string | Buffer,
    ) => Promise<[string | Buffer, string | Buffer]>;
  };
  directory: { letsencrypt: { production: string; staging: string }; buypass: { production: string } };
}

export interface IssueResult {
  ok: boolean;
  domain: string;
  expiresAt?: string | null;
  error?: string;
  staging?: boolean;
}

const RENEW_BEFORE_MS = 30 * 86400_000;

/**
 * Let's Encrypt 签发（DNS-01，走 Cloudflare）。
 * 选 DNS-01 而不是 HTTP-01：不需要占用 80 端口、支持通配符证书、
 * 且能顺手把域名的 A 记录建好（用户要的"配 CF keys 顺手分配域名"）。
 */
@Injectable()
export class AcmeService implements OnModuleInit {
  private readonly logger = new Logger(AcmeService.name);
  private acme: AcmeModule | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** 证书变更后通知监听器重载（由 ListenerManager 注入） */
  private reloadHook: (() => void | Promise<void>) | null = null;
  /** 正在签发的证书 id：防止续期扫描与手动签发并发重复下单 */
  private readonly issuing = new Set<string>();
  /**
   * HTTP-01 挑战内存表：token -> keyAuthorization。
   * ListenerManager 在站点解析之前拦截 /.well-known/acme-challenge/*，
   * 这样没有 Cloudflare 账号也能给 80 端口上的域名签证书。
   */
  private readonly challenges = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly cf: CloudflareService,
    private readonly tls: TlsService,
  ) {}

  /** 供 ListenerManager 查询（HTTP-01） */
  getChallenge(token: string): string | null {
    return this.challenges.get(token) ?? null;
  }

  onModuleInit(): void {
    // 每天 03:20 检查续期；启动 90 秒后先跑一次（避开启动高峰）
    this.timer = setInterval(() => void this.renewDueCertificates(), 6 * 3600_000);
    this.timer.unref?.();
    setTimeout(() => void this.renewDueCertificates(), 90_000).unref();
  }

  setReloadHook(fn: () => void | Promise<void>): void {
    this.reloadHook = fn;
  }

  private async loadAcme(): Promise<AcmeModule> {
    if (this.acme) return this.acme;
    const mod = (await import('acme-client')) as unknown as { default?: AcmeModule } & AcmeModule;
    this.acme = (mod.default ?? mod) as AcmeModule;
    return this.acme;
  }

  /** 账户私钥持久化（复用同一账户，避免触发 LE 频率限制） */
  private accountKey(): string {
    const dir = resolveTlsDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'acme-account.pem');
    if (existsSync(file)) return readFileSync(file, 'utf8');
    // 同步生成：仅在首次签发时发生
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    writeFileSync(file, privateKey, { mode: 0o600 });
    return privateKey;
  }

  /** 用 DoH 轮询 TXT 生效（CF 记录写入后全球传播通常 10-40 秒） */
  private async waitForTxt(name: string, expected: string, timeoutMs = 150_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, {
          headers: { accept: 'application/dns-json' },
          signal: AbortSignal.timeout(8_000),
        });
        const json = (await res.json()) as { Answer?: Array<{ data: string }> };
        const values = (json.Answer ?? []).map((a) => a.data.replace(/^"|"$/g, ''));
        if (values.includes(expected)) return true;
      } catch {
        /* 网络抖动，继续等 */
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    return false;
  }

  async issue(certId: string, opts: { staging?: boolean } = {}): Promise<IssueResult> {
    if (this.issuing.has(certId)) return { ok: false, domain: '', error: '该证书正在签发中' };
    this.issuing.add(certId);
    try {
      return await this.issueInner(certId, opts);
    } finally {
      this.issuing.delete(certId);
    }
  }

  private async issueInner(certId: string, opts: { staging?: boolean } = {}): Promise<IssueResult> {
    const cert = await this.prisma.certificate.findUnique({ where: { id: certId } });
    if (!cert) return { ok: false, domain: '', error: '证书不存在' };
    if (cert.provider !== 'letsencrypt') {
      return { ok: false, domain: cert.domain, error: '只有 letsencrypt 证书支持自动签发' };
    }

    const account = cert.dnsAccountId
      ? await this.prisma.dnsAccount.findUnique({ where: { id: cert.dnsAccountId } })
      : await this.prisma.dnsAccount.findFirst();
    // 没有 Cloudflare 账号时退回 HTTP-01（80 端口必须对本机可达）
    const challenge: 'dns-01' | 'http-01' = account ? 'dns-01' : 'http-01';

    await this.prisma.certificate.update({
      where: { id: cert.id },
      data: { status: 'pending', lastError: null, challenge },
    });

    try {
      const result = await this.doIssue(cert, account, opts.staging === true);
      await this.tls.invalidate();
      if (this.reloadHook) await this.reloadHook();
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.error(`签发失败 ${cert.domain}: ${msg}`);
      await this.prisma.certificate.update({
        where: { id: cert.id },
        data: { status: 'error', lastError: msg.slice(0, 1000) },
      });
      return { ok: false, domain: cert.domain, error: msg };
    }
  }

  private async doIssue(cert: Certificate, account: DnsAccount | null, staging: boolean): Promise<IssueResult> {
    const acme = await this.loadAcme();
    const domain = cert.domain;
    const altNames = String(cert.altNames ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allNames = [domain, ...altNames];

    // 通配符证书只能走 DNS-01（ACME 规范），没有 Cloudflare 账号时直接给出明确错误
    if (!account && allNames.some((n) => n.startsWith('*.'))) {
      throw new Error('通配符证书必须使用 DNS-01 验证，请先配置 Cloudflare 账号');
    }

    // 1) 有 CF 账号时：顺手把 A 记录指向本机（用户要求"配了 CF 就顺手分配域名"）
    let zoneId = '';
    if (account) {
      zoneId = account.zoneId || (await this.cf.resolveZoneId(account.apiToken, domain));
      if (account.autoDns) {
        const ip = account.publicIp || (await this.cf.detectPublicIp());
        if (!ip) throw new Error('无法探测本机公网 IP，请在 DNS 账号里手工填写');
        for (const name of allNames) {
          await this.cf.upsertA(account.apiToken, zoneId, name.replace(/^\*\./, ''), ip);
        }
        this.logger.log(`已更新 A 记录 ${allNames.join(', ')} -> ${ip}`);
      }
    }

    const client = new acme.Client({
      directoryUrl: staging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production,
      accountKey: this.accountKey(),
    });
    await client.createAccount({ termsOfServiceAgreed: true });

    // acme-client 返回 [私钥 PEM, CSR PEM]
    // 私钥类型由证书的 keyType 决定（默认 ec-256）：先把私钥生成好再交给 createCsr，
    // 这样既复用了 acme-client 的 CSR 封装，又能控制密钥算法。
    const keyType = normalizeKeyType(cert.keyType);
    const [certKeyPem, csr] = await acme.crypto.createCsr(
      {
        commonName: domain,
        altNames: allNames,
      },
      generatePrivateKeyPem(keyType),
    );

    const created: Array<{ zoneId: string; id: string }> = [];
    const httpTokens: string[] = [];
    const certPem = await client.auto({
      csr,
      email: process.env.ACME_EMAIL ?? `admin@${domain}`,
      termsOfServiceAgreed: true,
      challengePriority: account ? ['dns-01'] : ['http-01'],
      challengeCreateFn: async (
        authz: { identifier: { value: string } },
        challenge: { type: string; token: string },
        keyAuthorization: string,
      ) => {
        if (challenge.type === 'dns-01') {
          if (!account) throw new Error('dns-01 需要 Cloudflare 账号');
          const recordName = `_acme-challenge.${authz.identifier.value}`;
          const rec = await this.cf.createTxt(account.apiToken, zoneId, recordName, keyAuthorization);
          created.push({ zoneId, id: rec.id });
          this.logger.log(`已写入 TXT ${recordName}，等待生效…`);
          const ok = await this.waitForTxt(recordName, keyAuthorization);
          if (!ok) this.logger.warn(`TXT ${recordName} 未在超时内生效，仍继续验证`);
          return;
        }
        if (challenge.type === 'http-01') {
          this.challenges.set(challenge.token, keyAuthorization);
          httpTokens.push(challenge.token);
          this.logger.log(`HTTP-01 已就绪: ${authz.identifier.value}`);
          return;
        }
        throw new Error(`不支持的挑战类型: ${challenge.type}`);
      },
      challengeRemoveFn: async (_authz: unknown, challenge: { type: string; token?: string }) => {
        if (challenge.type === 'http-01' && challenge.token) {
          this.challenges.delete(challenge.token);
          return;
        }
        for (const rec of created.splice(0)) {
          if (account) await this.cf.deleteRecordQuiet(account.apiToken, rec.zoneId, rec.id);
        }
      },
    });
    for (const t of httpTokens) this.challenges.delete(t);

    const keyPem = String(certKeyPem);
    // acme-client 的 auto() 只返回证书链（cert + 中级），不含私钥；
    // 私钥必须来自 createCsr 的返回值——之前丢弃它导致证书缺 key 无法被 TLS 服务选中，
    // 表现为 HTTPS 一直回落自签、浏览器提示「连接不安全」。
    const { certOnly, keyOnly } = splitPemBundle(certPem, keyPem);
    if (!keyOnly || !keyOnly.includes('PRIVATE KEY')) {
      throw new Error('签发流程未取到私钥（CSR 返回值异常），已中止入库');
    }

    const expiresAt = readCertExpiry(certOnly) ?? new Date(Date.now() + 90 * 86400_000);
    await this.prisma.certificate.update({
      where: { id: cert.id },
      data: {
        certPem: certOnly,
        keyPem: keyOnly,
        status: 'active',
        expiresAt,
        lastError: null,
        dnsAccountId: account?.id ?? null,
      },
    });
    this.logger.log(`签发成功 ${domain}，到期 ${expiresAt.toISOString()}`);
    return { ok: true, domain, expiresAt: expiresAt.toISOString(), staging };
  }

  /**
   * 续期扫描：30 天内到期且允许自动续期的 LE 证书。
   * status=pending 的证书也重试——签发中途进程退出（OTA / 断电）会留下永久 pending，
   * 如果跳过它们，证书永远无法生效，HTTPS 只能一直回落自签。
   * 正在签发的证书由 issue() 的 issuing 集合去重，扫描不会并发下单。
   */
  async renewDueCertificates(): Promise<number> {
    const threshold = new Date(Date.now() + RENEW_BEFORE_MS);
    const due = await this.prisma.certificate.findMany({
      where: {
        provider: 'letsencrypt',
        autoRenew: true,
        OR: [{ expiresAt: null }, { expiresAt: { lt: threshold } }],
      },
    });
    // 老 DB 里 autoRenew 可能为 false：缺私钥的 pending/error 证书没有 expiresAt，
    // 补一次扫描机会（手动签发仍以用户点击为准）
    const stuck = await this.prisma.certificate.findMany({
      where: { provider: 'letsencrypt', autoRenew: false, status: 'pending' },
    });
    const all = [...due, ...stuck.filter((s) => !due.some((d) => d.id === s.id))];
    let n = 0;
    for (const cert of all) {
      const r = await this.issue(cert.id);
      if (r.ok) n++;
    }
    if (all.length > 0) this.logger.log(`续期扫描：${all.length} 张待处理，成功 ${n} 张`);
    return n;
  }
}

/** 支持的私钥类型（与前端下拉一致） */
export const KEY_TYPES = ['ec-256', 'ec-384', 'rsa-2048'] as const;
export type KeyType = (typeof KEY_TYPES)[number];

/** 归一化 keyType：未知值回落到默认 ec-256 */
export function normalizeKeyType(raw: string | null | undefined): KeyType {
  const t = String(raw ?? '').trim().toLowerCase();
  return (KEY_TYPES as readonly string[]).includes(t) ? (t as KeyType) : 'ec-256';
}

/**
 * 按 keyType 生成私钥 PEM。
 * ec 走 namedCurve（P-256 / P-384），rsa 固定 2048 位——只影响密钥算法与长度，
 * 不改动 acme-client 的 CSR 组装与签名流程。
 */
export function generatePrivateKeyPem(keyType: string): string {
  const type = normalizeKeyType(keyType);
  const privateKeyEncoding = { type: 'pkcs8', format: 'pem' } as const;
  const publicKeyEncoding = { type: 'spki', format: 'pem' } as const;
  if (type === 'rsa-2048') {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding,
      publicKeyEncoding,
    });
    return String(privateKey);
  }
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: type === 'ec-384' ? 'P-384' : 'P-256',
    privateKeyEncoding,
    publicKeyEncoding,
  });
  return String(privateKey);
}

/** 把 acme-client 返回的 "cert + key" 拼接 PEM 拆开 */
export function splitPemBundle(bundle: string, fallbackKey = ''): { certOnly: string; keyOnly: string } {
  const certs: string[] = [];
  const keys: string[] = [];
  const re = /-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bundle)) !== null) {
    if (m[1].includes('PRIVATE KEY')) keys.push(m[0]);
    else if (m[1].includes('CERTIFICATE')) certs.push(m[0]);
  }
  const fallbackKeys: string[] = [];
  if (fallbackKey) {
    const re2 = /-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g;
    let m2: RegExpExecArray | null;
    while ((m2 = re2.exec(fallbackKey)) !== null) if (m2[1].includes('PRIVATE KEY')) fallbackKeys.push(m2[0]);
  }
  return {
    certOnly: certs.join('\n'),
    keyOnly: (keys[0] ?? fallbackKeys[0]) ?? '',
  };
}
