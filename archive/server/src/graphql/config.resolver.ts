import { Args, Context, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfigService, normalizeBanScope, type AppConfigView } from '../config/app-config.service';
import { TrafficService } from '../traffic/traffic.service';
import { CrawlerService } from '../traffic/crawler.service';
import { ConfigCryptoService } from '../config/config-crypto.service';
import { BackupService, type BackupSnapshot } from '../config/backup.service';
import {
  buildConfigPayload,
  diffConfig,
  payloadDigest,
  restartRequiredFields,
  sanitizeIncoming,
  type ConfigPayload,
} from '../config/config-export';
import { parseOtaFullUrl, toOtaFullUrl } from '../config/ota-url';
import { AuditService } from '../audit/audit.service';
import { auditMeta } from '../common/audit-context';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  BackupPreviewModel,
  BackupRestoreResultModel,
  ConfigDiffModel,
  ConfigModel,
  StatsModel,
  UpdateConfigInput,
  VersionInfoModel,
  LicenseInfoModel,
  EngineStatusModel,
  EngineToggleResultModel,
  OtaSourceModel,
} from './types';
import { probeAllOtaSources } from '../ota/ota-sources';
import { VersionService } from '../version/version.service';
import { LicenseService } from '../version/license.service';
import { EngineService } from '../engine/engine.service';
import { normalizeEngineTier, type EngineTier } from '../engine/engine-tiers';

type ResolverContext = { req?: Request };

/** AppConfigView → GraphQL ConfigModel（含计算字段 otaFullUrl） */
function toConfigModel(c: AppConfigView): ConfigModel {
  return {
    upstreamBase: c.upstreamBase,
    loginExpiredStatus: c.loginExpiredStatus,
    loginExpiredMessage: c.loginExpiredMessage,
    consolePath: c.consolePath,
    consoleEnabled: c.consoleEnabled,
    consolePort: c.consolePort,
    defaultProxy: c.defaultProxy,
    theme: c.theme,
    minErrorSamples: c.minErrorSamples,
    bannedDefaultMethod: c.bannedDefaultMethod,
    banScope: c.banScope,
    otaBaseUrl: c.otaBaseUrl,
    otaShareCode: c.otaShareCode,
    otaFullUrl: toOtaFullUrl(c.otaBaseUrl, c.otaShareCode),
    cookieSecure: c.cookieSecure,
    corsOrigins: c.corsOrigins,
    trustedProxies: c.trustedProxies,
    maskSensitiveBody: c.maskSensitiveBody,
    maskSensitiveHeaders: c.maskSensitiveHeaders,
    wafTrustedIps: c.wafTrustedIps,
    wafWhitelistMode: c.wafWhitelistMode,
    crawlerConfig: c.crawlerConfig,
    deviceLookupEnabled: c.deviceLookupEnabled,
    deviceLookupUrl: c.deviceLookupUrl,
    deviceLookupParamTemplate: c.deviceLookupParamTemplate,
    deviceLookupProtocol: c.deviceLookupProtocol,
    deviceLookupUserFields: c.deviceLookupUserFields,
    maxUploadBytes: c.maxUploadBytes,
    dragPressMs: c.dragPressMs,
    defaultUpstreamFolder: c.defaultUpstreamFolder,
    unmatchedSiteRule: c.unmatchedSiteRule,
    uiDensity: c.uiDensity,
    usePreviewEngine: c.usePreviewEngine,
    engineTier: c.engineTier,
  };
}

@Resolver()
@UseGuards(JwtAuthGuard)
export class ConfigResolver {
  constructor(
    private readonly appConfig: AppConfigService,
    private readonly trafficService: TrafficService,
    private readonly versionService: VersionService,
    private readonly licenseService: LicenseService,
    private readonly crypto: ConfigCryptoService,
    private readonly audit: AuditService,
    /** v0.10.3：业务表备份（规则/规则组/会话/封禁等，此前完全没导出） */
    private readonly backup: BackupService,
    /**
     * v0.11.7：设置保存后立即失效实时评分用的参数缓存。
     * 否则「设置改了权重/阈值，流量页分数不变」——CrawlerService 里有 5s TTL 缓存。
     */
    private readonly crawler: CrawlerService,
    private readonly engine: EngineService,
  ) {}

  @Query(() => ConfigModel)
  async config(): Promise<ConfigModel> {
    return toConfigModel(await this.appConfig.get());
  }

  /**
   * v2.0.0-a5：OTA 权威源预设（GitHub 官方 + 国内加速站）及实时延迟。
   * 候选源全部来自服务端白名单常量，不接受前端传入；并发探测，单次最多 4s。
   */
  @Query(() => [OtaSourceModel])
  async otaSources(): Promise<OtaSourceModel[]> {
    return probeAllOtaSources();
  }

  @Mutation(() => ConfigModel)
  async updateConfig(@Args('input', { type: () => UpdateConfigInput }) input: UpdateConfigInput): Promise<ConfigModel> {
    const before = await this.appConfig.get();
    let c: AppConfigView;
    try {
      c = await this.appConfig.update({
        upstreamBase: input.upstreamBase,
        loginExpiredStatus: input.loginExpiredStatus,
        loginExpiredMessage: input.loginExpiredMessage,
        minErrorSamples: input.minErrorSamples,
        bannedDefaultMethod: input.bannedDefaultMethod,
        banScope: input.banScope === undefined ? undefined : normalizeBanScope(input.banScope),
        otaBaseUrl: input.otaBaseUrl,
        otaShareCode: input.otaShareCode,
        cookieSecure: input.cookieSecure,
        corsOrigins: input.corsOrigins,
        trustedProxies: input.trustedProxies,
        maskSensitiveBody: input.maskSensitiveBody,
        maskSensitiveHeaders: input.maskSensitiveHeaders,
        wafTrustedIps: input.wafTrustedIps,
        wafWhitelistMode: input.wafWhitelistMode as 'only' | 'exempt' | undefined,
        crawlerConfig: input.crawlerConfig,
        deviceLookupEnabled: input.deviceLookupEnabled,
        deviceLookupUrl: input.deviceLookupUrl,
        deviceLookupParamTemplate: input.deviceLookupParamTemplate,
        deviceLookupProtocol: input.deviceLookupProtocol,
        deviceLookupUserFields: input.deviceLookupUserFields,
        maxUploadBytes: input.maxUploadBytes,
        dragPressMs: input.dragPressMs,
        defaultUpstreamFolder: input.defaultUpstreamFolder,
        unmatchedSiteRule: input.unmatchedSiteRule,
        uiDensity: input.uiDensity as 'compact' | 'cozy' | 'large' | undefined,
        usePreviewEngine: input.usePreviewEngine,
        engineTier:
          input.engineTier === undefined ? undefined : (normalizeEngineTier(input.engineTier) as EngineTier),
      });
    } catch (e) {
      // 规范化函数抛的是普通 Error（地址非法 / 字符不在白名单），转成 400 语义
      throw new BadRequestException(String(e instanceof Error ? e.message : e));
    }
    // 更新源可能变了，版本缓存跟着作废
    this.versionService.clearCache();
    // v0.11.7：智能反爬参数可能变了，实时评分缓存立即失效（改完设置立刻生效）
    this.crawler.invalidateOptions();
    // v2.0.0-a3：档位变化 → 走带回退的切换流程（updateConfig 里 engineTier 已持久化）
    if (input.engineTier !== undefined && normalizeEngineTier(input.engineTier) !== normalizeEngineTier(before.engineTier ?? (before.usePreviewEngine ? 'rust-lite' : 'nest'))) {
      const st = await this.engine.switchTier(normalizeEngineTier(input.engineTier));
      if (st.activeTier !== normalizeEngineTier(input.engineTier)) {
        await this.appConfig.update({ engineTier: st.activeTier, usePreviewEngine: st.activeTier !== 'nest' });
      }
    }
    // v2.0.0：预览引擎开关翻转（未走档位路径）→ 启停 engine 进程并同步规则/上游
    else if (input.usePreviewEngine !== undefined && input.usePreviewEngine !== before.usePreviewEngine) {
      if (c.usePreviewEngine) {
        const st = await this.engine.start();
        if (st.healthy) await this.engine.syncConfig();
      } else {
        await this.engine.stop();
      }
    } else if (c.usePreviewEngine && input.upstreamBase !== undefined && input.upstreamBase !== before.upstreamBase) {
      // 已启用引擎且上游变了 → 热下发新上游
      await this.engine.syncUpstream();
    }
    return toConfigModel(c);
  }

  /** v2.0.0：engine 运行状态（设置页展示进程/健康/版本/统计） */
  @Query(() => EngineStatusModel)
  async engineStatus(): Promise<EngineStatusModel> {
    const s = await this.engine.status(true);
    return {
      enabled: s.enabled,
      binaryAvailable: s.binaryAvailable,
      binaryPath: s.binaryPath,
      processRunning: s.processRunning,
      processPid: s.processPid,
      healthy: s.healthy,
      version: s.health?.version ?? null,
      versionCode: s.health?.versionCode ?? null,
      ruleCount: s.health?.rules ?? null,
      upstream: s.health?.upstream ?? null,
      stats: s.stats ? JSON.stringify(s.stats) : null,
      lastError: s.lastError,
      listenAddr: s.listenAddr,
      controlAddr: s.controlAddr,
      tier: s.tier,
      activeTier: s.activeTier,
      preview: s.preview,
      switching: s.switching,
      availableTiers: s.availableTiers,
    };
  }

  /** v2.0.0-a3：切换引擎档位（含端口接管与失败回退）。 */
  @Mutation(() => EngineToggleResultModel)
  async switchEngineTier(@Args('tier') tier: string): Promise<EngineToggleResultModel> {
    const target = normalizeEngineTier(tier);
    // 先持久化期望档位，再切换；切换失败 EngineService 已回退 activeTier，
    // 这里把配置也同步回退，避免「配置显示新档位、实际跑旧档位」的不一致。
    await this.appConfig.update({ engineTier: target, usePreviewEngine: target !== 'nest' });
    const st = await this.engine.switchTier(target);
    let rulesSynced = 0;
    if (st.healthy) rulesSynced = (await this.engine.syncConfig()).rules;
    const rolledBack = st.activeTier !== target;
    if (rolledBack) {
      await this.appConfig.update({ engineTier: st.activeTier, usePreviewEngine: st.activeTier !== 'nest' });
    }
    return {
      enabled: st.activeTier !== 'nest',
      healthy: st.healthy,
      rulesSynced,
      message: rolledBack
        ? `切换 ${target} 失败：${st.lastError ?? '引擎不可用'}，已回退 ${st.activeTier}`
        : `已切换到 ${target}`,
    };
  }

  /** v2.0.0：把当前 DB 规则与上游重新下发到 engine（规则变更后手动刷新用） */
  @Mutation(() => EngineToggleResultModel)
  async syncEngineRules(): Promise<EngineToggleResultModel> {
    const s = await this.engine.status(false);
    if (!s.healthy) {
      return { enabled: s.enabled, healthy: false, rulesSynced: 0, message: 'engine 未运行，无需同步' };
    }
    const synced = await this.engine.syncConfig();
    return {
      enabled: s.enabled,
      healthy: true,
      rulesSynced: synced.rules,
      message: `已同步 ${synced.rules} 条规则${synced.upstream ? '' : '（上游下发失败）'}`,
    };
  }

  /**
   * v2.0.0：显式切换预览引擎（设置页开关专用）。
   * 与 updateConfig 分开：这里保证「先启停+同步，再回状态」，UI 一次拿到结果。
   */
  @Mutation(() => EngineToggleResultModel)
  async setPreviewEngine(@Args('enabled') enabled: boolean): Promise<EngineToggleResultModel> {
    const before = await this.appConfig.get();
    if (before.usePreviewEngine !== enabled) {
      // 旧开关语义：打开时若仍是 nest 档位，则默认启用 Rust Lite；关闭则切回 nest。
      const tier: EngineTier = enabled
        ? normalizeEngineTier(before.engineTier) === 'nest'
          ? 'rust-lite'
          : normalizeEngineTier(before.engineTier)
        : 'nest';
      await this.appConfig.update({ usePreviewEngine: enabled, engineTier: tier });
    }
    let healthy = false;
    let rulesSynced = 0;
    let message: string | null = null;
    if (enabled) {
      const st = await this.engine.start();
      healthy = st.healthy;
      if (healthy) {
        const synced = await this.engine.syncConfig();
        rulesSynced = synced.rules;
      }
      if (!st.binaryAvailable) message = '未找到 engine 二进制，请先构建或设置 ENGINE_BIN；已回退到稳定内核';
      else if (!healthy) message = st.lastError ?? 'engine 未就绪，已回退到稳定内核';
    } else {
      await this.engine.stop();
      message = '已切回稳定内核（NestJS）';
    }
    return { enabled, healthy, rulesSynced, message };
  }

  /**
   * OTA 单输入框：后端把完整 URL 拆成 otaBaseUrl + otaShareCode 两字段存库，
   * 历史两字段配置零迁移（完整 URL 由计算字段回填）。
   */
  @Mutation(() => ConfigModel)
  async updateOtaFullUrl(@Args('url') url: string, @Context() ctx?: ResolverContext): Promise<ConfigModel> {
    const parts = parseOtaFullUrl(url);
    const c = await this.appConfig.update({ otaBaseUrl: parts.baseUrl, otaShareCode: parts.shareCode });
    this.versionService.clearCache();
    // 分享码是敏感项：审计只记 baseUrl，不记 shareCode
    await this.audit.record({
      action: 'config.updateOtaFullUrl',
      ...auditMeta(ctx),
      detail: { baseUrl: parts.baseUrl, hasShareCode: !!parts.shareCode },
    });
    return toConfigModel(c);
  }

  /* ================= v0.10.3 完整备份（配置 + 业务表） =================
   * 历史 bug：exportConfig 只导出 24 个 AppConfig 字段，
   * 规则/规则组/会话/封禁/证书/站点全部不在白名单 —— 用户以为备份了整站，
   * 恢复后规则全丢。下面三个入口把业务表一起装进同一个加密信封。
   *
   * 信封结构（version=2）：
   *   { version: 2, exportedAt, config: {...AppConfig 24 字段...},
   *     data: { rule: [...], ruleGroup: [...], ... } }
   * version=1 的旧信封仍可恢复（只恢复 config 部分），保证向后兼容。
   */

  /** 完整导出：配置 + 业务表，整体口令加密 */
  @Query(() => String)
  async exportBackup(
    @Args('passphrase') passphrase: string,
    @Context() ctx?: ResolverContext,
  ): Promise<string> {
    const configPayload = buildConfigPayload(await this.appConfig.get());
    const business = await this.backup.export();
    const envelope = {
      version: 2,
      exportedAt: new Date().toISOString(),
      config: configPayload.config,
      data: business.data,
    };
    const text = this.crypto.encrypt(envelope, passphrase);
    await this.audit.record({
      action: 'backup.export',
      ...auditMeta(ctx),
      detail: {
        digest: payloadDigest(configPayload),
        tables: business.counts.filter((c) => c.rows > 0),
      },
    });
    return text;
  }

  /** 完整恢复预览：解密后统计各表行数 + 配置差异，不落库 */
  @Query(() => BackupPreviewModel)
  async previewBackup(
    @Args('passphrase') passphrase: string,
    @Args('payload') payload: string,
  ): Promise<BackupPreviewModel> {
    const snapshot = this.parseBackupEnvelope(passphrase, payload);
    const counts = await this.backup.preview(snapshot);
    return {
      version: 2,
      exportedAt: String(snapshot.exportedAt ?? ''),
      counts,
    };
  }

  /** 完整恢复：配置 + 业务表一次写入（业务表单事务，失败整体回滚） */
  @Mutation(() => BackupRestoreResultModel)
  async restoreBackup(
    @Args('passphrase') passphrase: string,
    @Args('payload') payload: string,
    @Args('apply') apply: boolean,
    @Context() ctx?: ResolverContext,
  ): Promise<BackupRestoreResultModel> {
    const snapshot = this.parseBackupEnvelope(passphrase, payload);
    const counts = await this.backup.preview(snapshot);
    if (!apply) {
      return { tables: counts, totalWritten: 0 };
    }
    const result = await this.backup.restore(snapshot);
    // 配置部分复用既有白名单写回（未知字段忽略，进程级字段需重启）
    if (snapshot.config && typeof snapshot.config === 'object') {
      try {
        await this.appConfig.update(
          sanitizeIncoming({
            version: 1,
            exportedAt: String(snapshot.exportedAt ?? ''),
            config: snapshot.config as Record<string, unknown>,
          }),
        );
        this.versionService.clearCache();
      } catch (e) {
        // 配置写回失败不回滚业务表（业务表已提交），但要明确告知
        throw new BadRequestException(
          `业务数据已恢复，但配置写回失败：${String(e instanceof Error ? e.message : e)}`,
        );
      }
    }
    await this.audit.record({
      action: 'backup.restore',
      ...auditMeta(ctx),
      detail: { tables: result.tables.filter((t) => t.written > 0), totalWritten: result.totalWritten },
    });
    return { tables: result.tables.map((t) => ({ table: t.table, rows: t.written })), totalWritten: result.totalWritten };
  }

  /** 解析备份信封：兼容 version=1（只有 config）与 version=2（config + data） */
  private parseBackupEnvelope(passphrase: string, payload: string): BackupSnapshot & {
    config?: Record<string, unknown>;
  } {
    const raw = this.crypto.decrypt(payload, passphrase);
    const version = Number(raw.version ?? 1);
    if (version === 1) {
      // 旧信封：只有 config，按空业务表处理（提示用户「这份备份不含规则」）
      return {
        version: 2,
        exportedAt: String(raw.exportedAt ?? ''),
        counts: [],
        data: {},
        config: (raw.config ?? {}) as Record<string, unknown>,
      };
    }
    return {
      version: 2,
      exportedAt: String(raw.exportedAt ?? ''),
      counts: [],
      data: (raw.data ?? {}) as BackupSnapshot['data'],
      config: (raw.config ?? {}) as Record<string, unknown>,
    };
  }

  /** 加密导出：返回 base64 JSON 信封文本；口令不落库、不进审计 */
  @Query(() => String)
  async exportConfig(
    @Args('passphrase') passphrase: string,
    @Context() ctx?: ResolverContext,
  ): Promise<string> {
    const payload = buildConfigPayload(await this.appConfig.get());
    const envelope = this.crypto.encrypt(payload, passphrase);
    await this.audit.record({
      action: 'config.export',
      ...auditMeta(ctx),
      detail: { version: payload.version, digest: payloadDigest(payload) },
    });
    return envelope;
  }

  /** 恢复前差异预览：解密 + 逐字段比对，不落库 */
  @Query(() => ConfigDiffModel)
  async previewConfigImport(
    @Args('passphrase') passphrase: string,
    @Args('payload') payload: string,
  ): Promise<ConfigDiffModel> {
    const incoming = this.crypto.decrypt(payload, passphrase) as unknown as ConfigPayload;
    return diffConfig(await this.appConfig.get(), incoming);
  }

  /**
   * 恢复配置：apply=false 只预览（复用 preview 口径）；apply=true 白名单写库。
   * 未知字段忽略，进程级字段恢复后由前端提示"需重启"。
   */
  @Mutation(() => ConfigDiffModel)
  async importConfig(
    @Args('passphrase') passphrase: string,
    @Args('payload') payload: string,
    @Args('apply') apply: boolean,
    @Context() ctx?: ResolverContext,
  ): Promise<ConfigDiffModel> {
    const incoming = this.crypto.decrypt(payload, passphrase) as unknown as ConfigPayload;
    const diff = diffConfig(await this.appConfig.get(), incoming);
    if (!apply) return diff;

    const changedFields = diff.changes.filter((c) => c.changed).map((c) => c.field);
    await this.audit.record({
      action: 'config.import',
      ...auditMeta(ctx),
      detail: {
        version: diff.version,
        digest: payloadDigest(incoming),
        changedFields,
        restartRequired: restartRequiredFields(diff),
      },
    });
    try {
      await this.appConfig.update(sanitizeIncoming(incoming));
    } catch (e) {
      throw new BadRequestException(`恢复配置失败：${String(e instanceof Error ? e.message : e)}`);
    }
    this.versionService.clearCache();
    return diff;
  }

  @Query(() => StatsModel)
  async stats(@Args('range', { type: () => Int, nullable: true }) range?: number): Promise<StatsModel> {
    const c = await this.appConfig.get();
    const s = await this.trafficService.stats(range ?? 24, c.minErrorSamples);
    // 显式映射：Service 的返回结构不直接暴露给 GraphQL Schema，
    // 以后 Service 内部字段调整（例如新增内部诊断字段）不会破坏对外的 GraphQL 契约。
    return {
      rangeHours: s.rangeHours,
      total: s.total,
      matched: s.matched,
      avgDurationMs: s.avgDurationMs,
      errorRate: s.errorRate,
      errorRateReady: s.errorRateReady,
      p50: s.p50,
      p95: s.p95,
      p99: s.p99,
      reqPerSec: s.reqPerSec,
      bytesIn: s.bytesIn,
      bytesOut: s.bytesOut,
      bytesTotal: s.bytesTotal,
      statusBuckets: {
        s2xx: s.statusBuckets.s2xx,
        s3xx: s.statusBuckets.s3xx,
        s4xx: s.statusBuckets.s4xx,
        s5xx: s.statusBuckets.s5xx,
        sBlocked: s.statusBuckets.sBlocked,
      },
      series: s.series,
      hourly: s.hourly,
      topPaths: s.topPaths,
      byMethod: s.byMethod,
      byStatus: s.byStatus,
      topRules: s.topRules,
    };
  }

  /** refresh=true 时清掉 1h 缓存立即回源（关于页「检查更新」按钮用） */
  @Query(() => VersionInfoModel)
  async versionInfo(@Args('refresh', { type: () => Boolean, nullable: true }) refresh?: boolean): Promise<VersionInfoModel> {
    if (refresh) this.versionService.clearCache();
    return this.versionService.info();
  }

  /** 许可证信息（关于页展示）：元信息 + LICENSE 全文 */
  @Query(() => LicenseInfoModel)
  licenseInfo(): LicenseInfoModel {
    return this.licenseService.info();
  }
}
