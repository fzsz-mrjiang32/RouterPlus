import { X509Certificate, createHash } from 'node:crypto';
import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, Logger, UseGuards } from '@nestjs/common';
import type { Prisma, Site } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { pickClientIp } from '../common/client-ip';
import { PrismaService } from '../prisma/prisma.service';
import { SiteService, normalizePrefix, sitePublicUrls, siteUpstreamDisplay, splitNames } from './site.service';
import { TlsService, readCertExpiry } from './tls.service';
import { AcmeService, normalizeKeyType } from './acme.service';
import { CloudflareService } from './cloudflare.service';
import { IdentityModuleService } from './identity-module.service';
import { ListenerManager } from './listener.manager';
import { PluginService } from '../plugins/plugin.service';
import { PluginKernelService } from '../plugins/kernel/plugin-kernel.service';
import { SystemService } from './system.service';
import { BannedIpService } from '../traffic/banned-ip.service';
import { AppConfigService } from '../config/app-config.service';
import {
  CertificateDetailModel,
  CertificateModel,
  DnsAccountModel,
  IdentityModuleModel,
  GatewayPortInput,
  GatewayPortModel,
  PluginModel,
  PortStatusModel,
  SiteInput,
  SiteModel,
} from './../graphql/gateway.types';
import { BannedIpModel } from '../graphql/types';

const logger = new Logger('GatewayResolver');

function toSiteModel(s: Site): SiteModel {
  return {
    id: s.id,
    name: s.name,
    enabled: s.enabled,
    listenPort: s.listenPort,
    tlsPort: s.tlsPort,
    protocols: s.protocols,
    portBindings: s.portBindings,
    serverNames: s.serverNames,
    sourcePath: s.sourcePath,
    tls: s.tls,
    certificateId: s.certificateId,
    targetScheme: s.targetScheme,
    targetHost: s.targetHost,
    targetPort: s.targetPort,
    targetPath: s.targetPath,
    preserveHost: s.preserveHost,
    identityModuleId: s.identityModuleId,
    extraHeaders: s.extraHeaders,
    isConsole: s.isConsole,
    blockExploits: s.blockExploits,
    blockWebsocket: s.blockWebsocket,
    http2: s.http2,
    cacheEnabled: s.cacheEnabled,
    cacheTtl: s.cacheTtl,
    orderNo: s.orderNo,
    note: s.note,
    publicUrls: sitePublicUrls(s),
    upstream: siteUpstreamDisplay(s),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function maskToken(token: string): string {
  if (!token) return '';
  if (token.length <= 8) return '***';
  return `${token.slice(0, 4)}${'*'.repeat(12)}${token.slice(-4)}`;
}

function daysLeft(d: Date | null | undefined): number | null {
  if (!d) return null;
  return Math.ceil((d.getTime() - Date.now()) / 86400_000);
}

@Resolver()
@UseGuards(JwtAuthGuard)
export class GatewayResolver {
  constructor(
    private readonly prisma: PrismaService,
    private readonly siteService: SiteService,
    private readonly tls: TlsService,
    private readonly acme: AcmeService,
    private readonly cf: CloudflareService,
    private readonly modules: IdentityModuleService,
    private readonly listeners: ListenerManager,
    private readonly pluginService: PluginService,
    private readonly system: SystemService,
    private readonly bannedIpService: BannedIpService,
    private readonly appConfig: AppConfigService,
    // v0.11.4 插件内核：hook / event / UI binder 的可观测入口
    private readonly pluginKernel: PluginKernelService,
  ) {}

  // ---------------- 站点 ----------------

  @Query(() => [SiteModel])
  async sites(): Promise<SiteModel[]> {
    return (await this.siteService.listAll()).map(toSiteModel);
  }

  @Mutation(() => SiteModel)
  async createSite(@Args('input', { type: () => SiteInput }) input: SiteInput): Promise<SiteModel> {
    validateSiteInput(input);
    const row = await this.siteService.create(toSiteData(input));
    await this.listeners.sync();
    if (input.autoCert) await this.provisionCert(row.id);
    const fresh = (await this.siteService.findById(row.id)) ?? row;
    await this.listeners.reload();
    return toSiteModel(fresh);
  }

  /**
   * 给站点自动申请 Let's Encrypt 证书：
   * 有 CF 账号走 DNS-01，没有就走 HTTP-01（80 端口由 ListenerManager 直接应答挑战）。
   * 异步签发，页面立即拿到站点，证书状态回证书页轮询。
   */
  private async provisionCert(siteId: string): Promise<void> {
    const site = await this.prisma.site.findUnique({ where: { id: siteId } });
    if (!site || site.certificateId) return;
    const wantsHttps =
      site.protocols === 'both' || site.protocols === 'https' || (site.protocols === 'legacy' && site.tls);
    if (!wantsHttps) return;
    const names = splitNames(site.serverNames);
    const domain = names.find((n) => !n.startsWith('*'));
    if (!domain) return;
    const account = await this.prisma.dnsAccount.findFirst();
    const cert = await this.prisma.certificate.create({
      data: {
        domain,
        altNames: names.filter((n) => n !== domain && !n.startsWith('*')).join(','),
        provider: 'letsencrypt',
        challenge: account ? 'dns-01' : 'http-01',
        status: 'pending',
        dnsAccountId: account?.id ?? null,
        autoRenew: true,
      },
    });
    await this.siteService.update(siteId, { certificateId: cert.id });
    void this.acme.issue(cert.id).catch((e) => logger.warn(`自动签发失败 ${domain}: ${String(e)}`));
  }


  @Mutation(() => SiteModel)
  async updateSite(
    @Args('id', { type: () => ID }) id: string,
    @Args('input', { type: () => SiteInput }) input: SiteInput,
  ): Promise<SiteModel> {
    validateSiteInput(input);
    const row = await this.siteService.update(id, toSiteData(input));
    await this.listeners.reload();
    if (input.autoCert) await this.provisionCert(id);
    const fresh = (await this.siteService.findById(id)) ?? row;
    return toSiteModel(fresh);
  }

  @Mutation(() => Boolean)
  async deleteSite(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    await this.siteService.remove(id);
    await this.listeners.sync();
    return true;
  }

  @Mutation(() => SiteModel)
  async toggleSite(
    @Args('id', { type: () => ID }) id: string,
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
  ): Promise<SiteModel> {
    const row = await this.siteService.toggle(id, enabled);
    await this.listeners.sync();
    return toSiteModel(row);
  }

  /** 一次性创建"域名 + A 记录 + 证书 + 站点"，用于 CF 一键接入 */
  @Mutation(() => SiteModel)
  async createSiteFromDomain(
    @Args('domain') domain: string,
    @Args('targetHost') targetHost: string,
    @Args('targetPort', { type: () => Int }) targetPort: number,
    @Args('targetScheme', { nullable: true }) targetScheme?: string,
    @Args('dnsAccountId', { nullable: true }) dnsAccountId?: string,
    @Args('listenPort', { type: () => Int, nullable: true }) listenPort?: number,
    @Args('issueCert', { type: () => Boolean, nullable: true }) issueCert?: boolean,
    @Args('sourcePath', { nullable: true }) sourcePath?: string,
    @Args('targetPath', { nullable: true }) targetPath?: string,
    @Args('protocols', { nullable: true }) protocols?: string,
    @Args('tlsPort', { type: () => Int, nullable: true }) tlsPort?: number,
  ): Promise<SiteModel> {
    const name = domain.trim().toLowerCase();
    if (!name) throw new BadRequestException('域名不能为空');
    const mode = protocols === 'http' || protocols === 'https' || protocols === 'legacy' ? protocols : 'both';

    let certId: string | null = null;
    if (issueCert !== false) {
      const cert = await this.prisma.certificate.create({
        data: {
          domain: name,
          altNames: `www.${name}`,
          provider: 'letsencrypt',
          challenge: dnsAccountId ? 'dns-01' : 'http-01',
          status: 'pending',
          dnsAccountId: dnsAccountId ?? null,
          autoRenew: true,
        },
      });
      certId = cert.id;
      // 异步签发，不阻塞页面；前端轮询证书状态
      void this.acme.issue(cert.id).catch((e) => logger.warn(`异步签发失败: ${String(e)}`));
    }

    const row = await this.siteService.create({
      name,
      enabled: true,
      listenPort: listenPort ?? 80,
      tlsPort: tlsPort ?? 443,
      protocols: mode,
      serverNames: name,
      sourcePath: normalizePrefix(sourcePath),
      tls: mode !== 'http',
      certificateId: certId,
      targetScheme: targetScheme ?? 'https',
      targetHost,
      targetPort,
      targetPath: normalizePrefix(targetPath),
      preserveHost: false,
      extraHeaders: '{}',
      orderNo: 100,
    });
    await this.listeners.sync();
    return toSiteModel(row);
  }

  // ---------------- 证书 ----------------

  @Query(() => [CertificateModel])
  async certificates(): Promise<CertificateModel[]> {
    const rows = await this.prisma.certificate.findMany({ orderBy: { createdAt: 'desc' } });
    return rows
      .filter((r) => r.domain !== '_rpplus_selfsigned')
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        altNames: r.altNames,
        provider: r.provider,
        challenge: r.challenge,
        status: r.status,
        expiresAt: r.expiresAt,
        lastError: r.lastError,
        dnsAccountId: r.dnsAccountId,
        keyType: r.keyType,
        autoRenew: r.autoRenew,
        hasKey: Boolean(r.keyPem),
        daysLeft: daysLeft(r.expiresAt),
        note: null,
        createdAt: r.createdAt,
      }));
  }

  /**
   * 证书详情：解析 certPem，展示签发者 / 序列号 / 签名算法 / SAN / 公钥等。
   * PEM 缺失或解析失败时各解析字段返回空串，不抛错——详情页不应该打不开。
   */
  @Query(() => CertificateDetailModel)
  async certificateDetail(@Args('id', { type: () => ID }) id: string): Promise<CertificateDetailModel> {
    const row = await this.prisma.certificate.findUnique({ where: { id } });
    if (!row) throw new BadRequestException({ status: 404, msg: '证书不存在', data: null });
    const base = {
      id: row.id,
      domain: row.domain,
      altNames: row.altNames,
      provider: row.provider,
      challenge: row.challenge,
      status: row.status,
      keyType: row.keyType,
      autoRenew: row.autoRenew,
      hasKey: Boolean(row.keyPem),
      expiresAt: row.expiresAt,
      daysLeft: daysLeft(row.expiresAt),
      lastError: row.lastError,
    };
    const empty = {
      subject: '',
      issuer: '',
      serialNumber: '',
      signatureAlgorithm: '',
      validFrom: '',
      validTo: '',
      subjectAltNames: '',
      publicKey: '',
      chainCount: 0,
    };
    if (!row.certPem) return { ...base, ...empty };
    try {
      // PEM 可能是证书链：逐段解析，取第一张（叶子）作为展示主体
      const blocks = row.certPem.split(/(?=-----BEGIN CERTIFICATE-----)/).filter((b) => b.includes('-----BEGIN CERTIFICATE-----'));
      const leaf = new X509Certificate(blocks[0]);
      const key = leaf.publicKey;
      let publicKey = '';
      try {
        const type = key.asymmetricKeyType ?? 'unknown';
        // deriveBits/size 需要类型断言，size 在 KeyObject 上以 (key as any).asymmetricKeyTypeSize 提供
        const size = (key as unknown as { asymmetricKeyTypeSize?: number }).asymmetricKeyTypeSize;
        publicKey = `${type.toUpperCase()}${size ? ` ${size} bit` : ''}`;
      } catch {
        publicKey = 'unknown';
      }
      return {
        ...base,
        subject: leaf.subject.replaceAll('\n', ', ').trim(),
        issuer: leaf.issuer.replaceAll('\n', ', ').trim(),
        // 每两个 hex 字符一组加冒号（01:AB:...），与 openssl -serial 输出一致
        serialNumber: leaf.serialNumber.match(/.{1,2}/g)?.join(':') ?? '',
        signatureAlgorithm: (leaf as unknown as { signatureAlgorithm?: string }).signatureAlgorithm ?? '',
        validFrom: new Date(leaf.validFrom).toISOString(),
        validTo: new Date(leaf.validTo).toISOString(),
        subjectAltNames: leaf.subjectAltName ?? '',
        publicKey,
        chainCount: blocks.length,
      };
    } catch (e) {
      logger.warn(`解析证书 ${row.domain} 失败: ${String(e)}`);
      return { ...base, ...empty, serialNumber: createHash('sha256').update(row.certPem).digest('hex').slice(0, 32) };
    }
  }

  @Mutation(() => CertificateModel)
  async createCertificate(
    @Args('domain') domain: string,
    @Args('altNames', { nullable: true }) altNames?: string,
    @Args('dnsAccountId', { nullable: true }) dnsAccountId?: string,
    @Args('keyType', { nullable: true }) keyType?: string,
    @Args('challenge', { nullable: true }) challenge?: string,
  ): Promise<CertificateModel> {
    const cleanDomain = domain.trim().toLowerCase();
    const cleanAlt = String(altNames ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .join(',');
    // 通配符证书只能走 DNS-01（ACME 规范），这里强制纠正，避免前端漏判
    const wantsWildcard = [cleanDomain, ...cleanAlt.split(',')].some((n) => n.startsWith('*.'));
    const mode = wantsWildcard ? 'dns-01' : challenge === 'http-01' ? 'http-01' : 'dns-01';
    const row = await this.prisma.certificate.create({
      data: {
        domain: cleanDomain,
        altNames: cleanAlt,
        provider: 'letsencrypt',
        challenge: mode,
        status: 'pending',
        dnsAccountId: dnsAccountId ?? null,
        keyType: normalizeKeyType(keyType),
        autoRenew: true,
      },
    });
    return {
      id: row.id,
      domain: row.domain,
      altNames: row.altNames,
      provider: row.provider,
      challenge: row.challenge,
      status: row.status,
      expiresAt: null,
      lastError: null,
      dnsAccountId: row.dnsAccountId,
      keyType: row.keyType,
      autoRenew: true,
      hasKey: false,
      daysLeft: null,
      note: null,
      createdAt: row.createdAt,
    };
  }

  @Mutation(() => String)
  async issueCertificate(
    @Args('id', { type: () => ID }) id: string,
    @Args('staging', { type: () => Boolean, nullable: true }) staging?: boolean,
  ): Promise<string> {
    const r = await this.acme.issue(id, { staging: staging === true });
    if (!r.ok) throw new BadRequestException(r.error ?? '签发失败');
    return r.expiresAt ?? '';
  }

  @Mutation(() => CertificateModel)
  async createSelfSignedCert(
    @Args('domain') domain: string,
    @Args('altNames', { nullable: true }) altNames?: string,
  ): Promise<CertificateModel> {
    const row = await this.tls.issueSelfSigned(
      domain.trim().toLowerCase(),
      String(altNames ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
    await this.listeners.reload();
    return {
      id: row.id,
      domain: row.domain,
      altNames: row.altNames,
      provider: row.provider,
      challenge: row.challenge,
      status: row.status,
      expiresAt: row.expiresAt,
      lastError: null,
      dnsAccountId: null,
      keyType: row.keyType,
      autoRenew: false,
      hasKey: true,
      daysLeft: daysLeft(row.expiresAt),
      note: null,
      createdAt: row.createdAt,
    };
  }

  @Mutation(() => CertificateModel)
  async uploadCertificate(
    @Args('domain') domain: string,
    @Args('certPem') certPem: string,
    @Args('keyPem') keyPem: string,
    @Args('altNames', { nullable: true }) altNames?: string,
  ): Promise<CertificateModel> {
    const row = await this.tls.saveManual(
      domain.trim().toLowerCase(),
      certPem,
      keyPem,
      String(altNames ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
    await this.listeners.reload();
    return {
      id: row.id,
      domain: row.domain,
      altNames: row.altNames,
      provider: row.provider,
      challenge: row.challenge,
      status: row.status,
      expiresAt: row.expiresAt ?? readCertExpiry(certPem),
      lastError: null,
      dnsAccountId: null,
      keyType: row.keyType,
      autoRenew: false,
      hasKey: true,
      daysLeft: daysLeft(row.expiresAt),
      note: null,
      createdAt: row.createdAt,
    };
  }

  @Mutation(() => Boolean)
  async deleteCertificate(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    await this.prisma.site.updateMany({ where: { certificateId: id }, data: { certificateId: null, tls: false } });
    await this.prisma.certificate.delete({ where: { id } });
    await this.listeners.reload();
    return true;
  }

  // ---------------- IP 封禁 ----------------

  @Query(() => [BannedIpModel])
  async bannedIps() {
    return (await this.bannedIpService.list()).map((r) => ({
      id: r.id,
      ip: r.ip,
      reason: r.reason,
      method: r.method,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    }));
  }

  /**
   * 受保护 IP：访问控制台的机器（当前请求来源 + 活跃管理会话 IP）+ 服务端自身地址。
   * 前端据此禁用封禁按钮并打「本机」标签，服务端封禁时仍会二次校验。
   */
  @Query(() => [String])
  async localMachineIps(@Context() ctx?: { req?: unknown }): Promise<string[]> {
    const req = (ctx?.req ?? null) as Parameters<typeof pickClientIp> [0] | null;
    return this.bannedIpService.protectedIps(req ? pickClientIp(req) : null);
  }

  @Mutation(() => BannedIpModel)
  async banIp(
    @Context() ctx?: { req?: unknown },
    @Args('ip') ip?: string,
    @Args('reason', { nullable: true }) reason?: string,
    @Args('expiresAt', { type: () => Date, nullable: true }) expiresAt?: Date | null,
    @Args('method', { nullable: true }) method?: string,
  ) {
    if (!ip) throw new BadRequestException({ status: 400, msg: 'ip 不能为空', data: null });
    const req = (ctx?.req ?? null) as Parameters<typeof pickClientIp> [0] | null;
    const protectedIps = await this.bannedIpService.protectedIps(req ? pickClientIp(req) : null);
    // 未指定方式时用全局默认（设置页可改）
    const m = method ?? (await this.appConfig.get()).bannedDefaultMethod;
    const row = await this.bannedIpService.ban(ip, reason, expiresAt ?? null, protectedIps, m);
    return { id: row.id, ip: row.ip, reason: row.reason, method: row.method, createdAt: row.createdAt, expiresAt: row.expiresAt };
  }

  @Mutation(() => Boolean)
  async unbanIp(@Args('ip') ip: string): Promise<boolean> {
    return this.bannedIpService.unban(ip);
  }

  // ---------------- DNS 账号 ----------------

  @Query(() => [DnsAccountModel])
  async dnsAccounts(): Promise<DnsAccountModel[]> {
    const rows = await this.prisma.dnsAccount.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      provider: r.provider,
      apiTokenMasked: maskToken(r.apiToken),
      zoneId: r.zoneId,
      autoDns: r.autoDns,
      publicIp: r.publicIp,
      note: r.note,
      createdAt: r.createdAt,
    }));
  }

  @Mutation(() => [String])
  async testDnsToken(@Args('apiToken') apiToken: string): Promise<string[]> {
    try {
      const zones = await this.cf.verifyToken(apiToken);
      return zones.map((z) => z.name);
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : String(e));
    }
  }

  @Mutation(() => DnsAccountModel)
  async saveDnsAccount(
    @Args('id', { nullable: true }) id?: string,
    @Args('name', { nullable: true }) name?: string,
    @Args('apiToken', { nullable: true }) apiToken?: string,
    @Args('zoneId', { nullable: true }) zoneId?: string,
    @Args('autoDns', { type: () => Boolean, nullable: true }) autoDns?: boolean,
    @Args('publicIp', { nullable: true }) publicIp?: string,
    @Args('domain', { nullable: true }) domain?: string,
  ): Promise<DnsAccountModel> {
    const existing = id ? await this.prisma.dnsAccount.findUnique({ where: { id } }) : null;
    const token = apiToken && apiToken.trim() && !apiToken.includes('*') ? apiToken.trim() : existing?.apiToken;
    if (!token) throw new BadRequestException('API Token 不能为空');
    const cleanDomain = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
    let finalZoneId = zoneId ?? existing?.zoneId ?? '';
    if (!finalZoneId && cleanDomain) {
      try {
        finalZoneId = await this.cf.resolveZoneId(token, cleanDomain);
      } catch (e) {
        logger.warn(`zoneId 自动反查失败 ${cleanDomain}: ${String(e)}`);
      }
    }
    const row = existing
      ? await this.prisma.dnsAccount.update({
          where: { id: existing.id },
          data: {
            name: name ?? existing.name,
            apiToken: token,
            zoneId: finalZoneId,
            autoDns: autoDns ?? existing.autoDns,
            publicIp: publicIp ?? existing.publicIp,
          },
        })
      : await this.prisma.dnsAccount.create({
          data: {
            name: name?.trim() || 'Cloudflare',
            provider: 'cloudflare',
            apiToken: token,
            zoneId: finalZoneId,
            autoDns: autoDns ?? true,
            publicIp: publicIp ?? '',
          },
        });
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      apiTokenMasked: maskToken(row.apiToken),
      zoneId: row.zoneId,
      autoDns: row.autoDns,
      publicIp: row.publicIp,
      note: row.note,
      createdAt: row.createdAt,
    };
  }

  @Mutation(() => Boolean)
  async deleteDnsAccount(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    await this.prisma.dnsAccount.delete({ where: { id } });
    return true;
  }

  /** 探测本机公网 IP（供自动 A 记录使用） */
  @Mutation(() => String)
  async detectPublicIp(): Promise<string> {
    return (await this.cf.detectPublicIp()) ?? '';
  }

  // ---------------- 身份模块 ----------------

  @Query(() => [IdentityModuleModel])
  async identityModules(): Promise<IdentityModuleModel[]> {
    const rows = await this.modules.listWithScope();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      config: r.config,
      enabled: r.enabled,
      note: r.note,
      siteIds: r.siteIds,
      createdAt: r.createdAt,
    }));
  }

  @Mutation(() => IdentityModuleModel)
  async createIdentityModule(
    @Args('name') name: string,
    @Args('kind') kind: string,
    @Args('config', { nullable: true }) config?: string,
    @Args('note', { nullable: true }) note?: string,
  ): Promise<IdentityModuleModel> {
    const row = await this.modules.create({ name, kind, config: config ?? '{}', note: note ?? null });
    return { ...row, siteIds: [] };
  }

  @Mutation(() => IdentityModuleModel)
  async updateIdentityModule(
    @Args('id', { type: () => ID }) id: string,
    @Args('name', { nullable: true }) name?: string,
    @Args('kind', { nullable: true }) kind?: string,
    @Args('config', { nullable: true }) config?: string,
    @Args('enabled', { type: () => Boolean, nullable: true }) enabled?: boolean,
    @Args('note', { nullable: true }) note?: string,
  ): Promise<IdentityModuleModel> {
    const row = await this.modules.update(id, { name, kind, config, enabled, note });
    const withScope = (await this.modules.listWithScope()).find((m) => m.id === id);
    return { ...row, siteIds: withScope?.siteIds ?? [] };
  }

  @Mutation(() => Boolean)
  async setIdentityModuleScope(
    @Args('id', { type: () => ID }) id: string,
    @Args('siteIds', { type: () => [String] }) siteIds: string[],
  ): Promise<boolean> {
    await this.modules.setScope(id, siteIds);
    await this.listeners.sync();
    return true;
  }

  @Mutation(() => Boolean)
  async deleteIdentityModule(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    await this.modules.remove(id);
    await this.listeners.sync();
    return true;
  }

  // ---------------- 插件 ----------------

  @Query(() => [PluginModel])
  async plugins(): Promise<PluginModel[]> {
    const rows = await this.pluginService.list();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      enabled: r.enabled,
      config: r.config,
      configSchema: r.configSchema,
      note: r.note,
      capabilities: r.capabilities,
      description: r.description,
      builtin: r.builtin,
      hooks: r.hooks,
      listens: r.listens,
    }));
  }

  /**
   * v0.11.4：插件内核快照（JSON 文本）。
   * 返回切点挂载、事件订阅与最近事件，便于排障「某个 hook 到底有没有跑」。
   */
  @Query(() => String, { name: 'pluginKernel' })
  kernelSnapshot(): string {
    return JSON.stringify(this.pluginKernel.snapshot());
  }

  @Mutation(() => [PluginModel])
  async togglePlugin(
    @Args('id', { type: () => ID }) id: string,
    @Args('enabled', { type: () => Boolean }) enabled: boolean,
  ): Promise<PluginModel[]> {
    const rows = await this.pluginService.toggle(id, enabled);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      enabled: r.enabled,
      config: r.config,
      configSchema: r.configSchema,
      note: r.note,
      capabilities: r.capabilities,
      description: r.description,
      builtin: r.builtin,
      hooks: r.hooks,
      listens: r.listens,
    }));
  }

  @Mutation(() => [PluginModel])
  async savePluginConfig(
    @Args('id', { type: () => ID }) id: string,
    @Args('config') config: string,
  ): Promise<PluginModel[]> {
    const rows = await this.pluginService.saveConfig(id, config);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      enabled: r.enabled,
      config: r.config,
      configSchema: r.configSchema,
      note: r.note,
      capabilities: r.capabilities,
      description: r.description,
      builtin: r.builtin,
      hooks: r.hooks,
      listens: r.listens,
    }));
  }

  // ---------------- 监听端口 / 系统 ----------------

  @Query(() => [PortStatusModel])
  async ports(): Promise<PortStatusModel[]> {
    return this.listeners.listStatus();
  }

  /**
   * 端口管理：手工声明的端口 + 运行时真实状态。
   * 绑定失败的端口也会出现在列表里（listening=false + error），
   * 页面据此显示「不可用」，但不影响其他端口和进程启动。
   */
  @Query(() => [GatewayPortModel])
  async gatewayPorts(): Promise<GatewayPortModel[]> {
    const [rows, statuses] = await Promise.all([
      this.prisma.gatewayPort.findMany({ orderBy: { port: 'asc' } }),
      Promise.resolve(this.listeners.listStatus()),
    ]);
    const out: GatewayPortModel[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      const st = statuses.find((s) => s.port === row.port);
      seen.add(row.port);
      out.push({
        id: row.id,
        port: row.port,
        tls: st?.tls ?? row.tls,
        enabled: row.enabled,
        note: row.note,
        listening: row.enabled ? (st?.listening ?? false) : false,
        sites: st?.sites ?? 0,
        console: st?.console ?? false,
        error: row.enabled ? (st?.error ?? null) : null,
        source: 'declared',
        protocol: st?.protocol ?? String((row as { protocol?: string }).protocol ?? 'http'),
      });
    }
    for (const st of statuses) {
      if (seen.has(st.port)) continue;
      out.push({
        id: `runtime:${st.port}`,
        port: st.port,
        tls: st.tls,
        enabled: true,
        note: st.console ? '控制台 / 主端口' : `${st.sites} 个站点在用`,
        listening: st.listening,
        sites: st.sites,
        console: st.console,
        error: st.error ?? null,
        source: st.console ? 'console' : 'site',
        protocol: st.protocol ?? 'http',
      });
    }
    return out.sort((a, b) => a.port - b.port);
  }

  @Mutation(() => [GatewayPortModel])
  async saveGatewayPort(@Args('input', { type: () => GatewayPortInput }) input: GatewayPortInput): Promise<GatewayPortModel[]> {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BadRequestException({ status: 400, msg: '端口必须是 1–65535 的整数', data: null });
    }
    // 入站协议白名单校验，非法值回退 http（socks5/transparent 端口强制非 TLS）
    const requestedProtocol = String((input as { protocol?: string }).protocol ?? 'http');
    const protocol = requestedProtocol === 'socks5' || requestedProtocol === 'transparent' ? requestedProtocol : 'http';
    const data = {
      port,
      tls: protocol === 'http' ? (input.tls ?? false) : false,
      enabled: input.enabled ?? true,
      note: input.note?.trim() || null,
      protocol,
    };
    try {
      if (input.id) await this.prisma.gatewayPort.update({ where: { id: input.id }, data });
      else await this.prisma.gatewayPort.create({ data });
    } catch (e) {
      const msg = String((e as { code?: string }).code ?? '') === 'P2002' ? `端口 ${port} 已在端口管理里配置过` : '保存端口失败';
      throw new BadRequestException({ status: 400, msg, data: null });
    }
    // 立刻收敛：绑定失败只会体现在该端口的 status.error 上，不影响其他端口
    await this.listeners.sync();
    return this.gatewayPorts();
  }

  @Mutation(() => [GatewayPortModel])
  async deleteGatewayPort(@Args('id', { type: () => ID }) id: string): Promise<GatewayPortModel[]> {
    await this.prisma.gatewayPort.deleteMany({ where: { id } });
    await this.listeners.sync();
    return this.gatewayPorts();
  }

  /** 保存进程级参数（写 .env）并重启；返回重启前的提示 */
  @Mutation(() => String)
  async saveProcessConfig(
    @Args('consolePath', { nullable: true }) consolePath?: string,
    @Args('consolePort', { type: () => Int, nullable: true }) consolePort?: number,
    @Args('consoleEnabled', { type: () => Boolean, nullable: true }) consoleEnabled?: boolean,
  ): Promise<string> {
    const changed = await this.system.applyProcessConfig({ consolePath, consolePort, consoleEnabled });
    if (!changed) return 'unchanged';
    this.system.scheduleRestart();
    return 'restarting';
  }

  @Mutation(() => String)
  async saveRuntimeConfig(
    @Args('upstreamBase', { nullable: true }) upstreamBase?: string,
    @Args('defaultProxy', { type: () => Boolean, nullable: true }) defaultProxy?: boolean,
    @Args('theme', { nullable: true }) theme?: string,
  ): Promise<string> {
    await this.system.applyRuntimeConfig({ upstreamBase, defaultProxy, theme });
    return 'ok';
  }

  @Mutation(() => String)
  async restartGateway(): Promise<string> {
    this.system.scheduleRestart();
    return 'restarting';
  }
}

function validateSiteInput(input: SiteInput): void {
  if (!input.name?.trim()) throw new BadRequestException('站点名称不能为空');
  if (!Number.isInteger(input.listenPort) || input.listenPort < 1 || input.listenPort > 65535)
    throw new BadRequestException('监听端口必须在 1-65535 之间');
  if (!Number.isInteger(input.tlsPort) || input.tlsPort < 1 || input.tlsPort > 65535)
    throw new BadRequestException('HTTPS 端口必须在 1-65535 之间');
  if (!input.targetHost?.trim()) throw new BadRequestException('上游主机不能为空');
  if (!Number.isInteger(input.targetPort) || input.targetPort < 1 || input.targetPort > 65535)
    throw new BadRequestException('上游端口必须在 1-65535 之间');
  if (!['http', 'https'].includes(input.targetScheme)) throw new BadRequestException('上游协议只支持 http/https');
  if (!['both', 'http', 'https', 'legacy'].includes(input.protocols))
    throw new BadRequestException('协议模式只支持 both/http/https/legacy');
  const names = splitNames(input.serverNames);
  if (names.length > 0 && input.listenPort < 1024) {
    // 低端口通常需要 root，不强校验，只提示由前端处理
    logger.warn(`站点 ${input.name} 使用低端口 ${input.listenPort}`);
  }
}

function toSiteData(input: SiteInput): Prisma.SiteUncheckedCreateInput {
  const tls = input.protocols === 'http' ? false : input.protocols === 'legacy' ? input.tls : true;
  return {
    name: input.name.trim(),
    enabled: input.enabled,
    listenPort: input.listenPort,
    tlsPort: input.tlsPort,
    protocols: input.protocols,
    portBindings: input.portBindings ?? '',
    serverNames: splitNames(input.serverNames).join(','),
    sourcePath: normalizePrefix(input.sourcePath),
    tls,
    certificateId: input.certificateId ?? null,
    targetScheme: input.targetScheme,
    targetHost: input.targetHost.trim(),
    targetPort: input.targetPort,
    targetPath: normalizePrefix(input.targetPath),
    preserveHost: input.preserveHost,
    identityModuleId: input.identityModuleId ?? null,
    extraHeaders: input.extraHeaders ?? '{}',
    blockExploits: input.blockExploits === true,
    blockWebsocket: input.blockWebsocket === true,
    http2: input.http2 !== false,
    cacheEnabled: input.cacheEnabled === true,
    cacheTtl: clampCacheTtl(input.cacheTtl),
    orderNo: input.orderNo ?? 100,
    note: input.note ?? null,
  };
}

/** 缓存 TTL 兜底：1s ~ 1 天，非法值回落到 60s */
export function clampCacheTtl(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 60;
  const n = Math.trunc(raw);
  if (n < 1) return 1;
  if (n > 86_400) return 86_400;
  return n;
}

