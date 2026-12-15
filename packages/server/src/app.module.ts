import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import path from 'node:path';

import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { TrafficModule } from './traffic/traffic.module';
import { GraphqlAuthMiddleware } from './auth/graphql-auth.middleware';
import { normalizeConsolePath } from './config/app-config.service';
import { AppConfigModule } from './config/app-config.module';
import { RulesService } from './rules/rules.service';
import { RuleStatsService } from './rules/rule-stats.service';
import { SessionsService } from './traffic/sessions.service';
import { BannedService } from './traffic/banned.service';
import { IdentityService } from './traffic/identity.service';
import { RawController } from './traffic/raw.controller';
import { ToolsController } from './tools/tools.controller';
import { OtaController } from './ota/ota.controller';
import { ReplayController } from './replay/replay.controller';
import { EventsController } from './events/events.controller';
import { RulesResolver } from './graphql/rules.resolver';
import { CrawlerResolver } from './graphql/crawler.resolver';
import { CrawlerService } from './traffic/crawler.service';
import { ConfigCryptoService } from './config/config-crypto.service';
import { ManagedFileService } from './rules/managed-file.service';
import { ManagedFileController } from './rules/managed-file.controller';
import { HostHtmlService } from './rules/host-html.service';
import { RewriteToolResolver } from './graphql/rewrite-tool.resolver';
import { TrafficResolver } from './graphql/traffic.resolver';
import { SessionsResolver } from './graphql/sessions.resolver';
import { ConfigResolver } from './graphql/config.resolver';
import { RuleGroupResolver } from './graphql/rule-group.resolver';
import { AuditResolver } from './graphql/audit.resolver';
import { LogResolver } from './graphql/log.resolver';
import { KickResolver } from './graphql/kick.resolver';
import { WafResolver } from './graphql/waf.resolver';
import { IpIdentityResolver } from './graphql/ip-identity.resolver';
import { DnsResolver } from './graphql/dns.resolver';
import { IpIdentityService } from './traffic/ip-identity.service';
import { IpMetaService } from './traffic/ip-meta.service';
import { IpBatchResolver } from './graphql/ip-batch.resolver';
import { StrategyResolver } from './graphql/strategy.resolver';
import { StrategyService } from './strategy/strategy.service';

import { SiteService } from './gateway/site.service';
import { TlsService } from './gateway/tls.service';
import { CloudflareService } from './gateway/cloudflare.service';
import { AcmeService } from './gateway/acme.service';
import { IdentityModuleService } from './gateway/identity-module.service';
import { IdentityRunnerService } from './gateway/identity-runner.service';
import { ListenerManager } from './gateway/listener.manager';
import { SystemService } from './gateway/system.service';
import { GatewayResolver } from './gateway/gateway.resolver';
import { PluginService } from './plugins/plugin.service';
import { PluginSearchService } from './plugins/kernel/plugin-search.service';
import { PluginsModule } from './plugins/plugins.module';
import { RuleGroupService } from './rules/rule-group.service';
import { AssetService } from './rules/asset.service';
import { AssetController } from './rules/asset.controller';
import { UserGroupService } from './traffic/user-group.service';
import { BannedIpService } from './traffic/banned-ip.service';
import { WafAccessService } from './traffic/waf-access.service';
import { RawDownloadTokenService } from './traffic/raw-download-token.service';
import { DeviceLookupService } from './traffic/device-lookup.service';
import { IdentityMergeService } from './traffic/identity-merge.service';
import { DeviceLookupBackfillService } from './traffic/device-lookup-backfill.service';
import { UnderAttackService } from './traffic/under-attack.service';
import { UnderAttackResolver } from './graphql/under-attack.resolver';
import { DbSizeService } from './traffic/db-size.service';
import { WafAccessResolver } from './graphql/waf-access.resolver';
import { KickService } from './kick/kick.service';
import { VersionService } from './version/version.service';
import { LicenseService } from './version/license.service';
import { AuditService } from './audit/audit.service';
import { AuditInterceptor } from './audit/audit.interceptor';
import { ApiKeyService } from './api-keys/api-key.service';
import { ApiKeyGuard } from './api-keys/api-key.guard';
import { ApiV1Controller } from './api-keys/api-v1.controller';
import { UserPolicyService } from './user-policy/user-policy.service';
import { ApiKeyResolver } from './graphql/api-key.resolver';
// RP++ 新增：Pages / Workers / 资源占用
import { PageService } from './rules/page.service';
import { WorkerService } from './traffic/worker.service';
import { ResourceService } from './gateway/resource.service';
import { RpplusResolver } from './graphql/rpplus.resolver';
// v2.0.0：Rust engine 数据面生命周期管理
import { EngineService } from './engine/engine.service';
// v2.0.0-a14：集群 master/slave（注册 + 快照 + 心跳 + 状态汇总）
import { ClusterService } from './cluster/cluster.service';
import { ClusterController } from './cluster/cluster.controller';
import { ClusterResolver } from './cluster/cluster.resolver';
import { NodeTokenGuard } from './cluster/node-token.guard';
import { SlaveSyncService } from './cluster/slave-sync.service';
import { WsStatsService } from './proxy/ws-stats.service';
import { WsStatsResolver } from './proxy/ws-stats.resolver';
// v2.0.0-a14：CDN 缓存规则 / 统计 / 清除
import { CdnService } from './proxy/cdn.service';
import { CdnResolver } from './proxy/cdn.resolver';
// v2.0.0-a14：WebSocket 规则
import { WsRuleService } from './proxy/ws-rules.service';

const CONSOLE_PATH = normalizeConsolePath(process.env.CONSOLE_PATH);

@Module({
  imports: [
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      autoSchemaFile: path.join(process.cwd(), 'schema.gql'),
      sortSchema: true,
      csrfPrevention: false,
      // 默认关闭 introspection（减少 API 面暴露）；调试需要时设 GRAPHQL_INTROSPECTION=1
      introspection: process.env.GRAPHQL_INTROSPECTION === '1',
      // GraphQL 不受 setGlobalPrefix 影响，路径要显式带上控制台前缀
      path: `${CONSOLE_PATH}/graphql`,
      context: ({ req, res }: { req: unknown; res: unknown }) => ({ req, res }),
    }),
    PrismaModule,
    AppConfigModule,
    AuthModule,
    TrafficModule,
    // v0.11.4 插件内核（@Global）：hook / event / UI binder，全进程单实例
    PluginsModule,
  ],
  controllers: [
    // v0.11.1：机器接口（API 密钥鉴权，不走 JWT/HMAC）
    ApiV1Controller,
    RawController,
    ToolsController,
    OtaController,
    ReplayController,
    EventsController,
    AssetController,
    ManagedFileController,
    // v2.0.0-a14：集群内部接口（rpnode_ 鉴权）
    ClusterController,
  ],
  providers: [
    RulesService,
    // 规则匹配/执行双口径内存计数（15s flush；F10.19），供 proxy 与 rules resolver 注入
    RuleStatsService,
    SessionsService,
    BannedService,
    IdentityService,
    RuleGroupService,
    AssetService,
    ManagedFileService,
    CrawlerService,
    ConfigCryptoService,
    HostHtmlService,
    UserGroupService,
    BannedIpService,
    // WAF 访问控制（F10.22）：快照判定供 proxy 注入；CRUD/导入在 WafAccessResolver
    WafAccessService,
    // 原文下载一次性 token（F10.28）：注册在 AppModule 以复用 AuthModule 导出的 JwtService
    RawDownloadTokenService,
    // deviceId 反查（F10.27）：仅 query 类请求骨架
    DeviceLookupService,
    // v0.9.6：deviceId → 真人反查 + 历史批量归集
    IdentityMergeService,
    // v2.0.0-a14：定时扫描「待识别」设备号，自动补反查 + 归集历史
    DeviceLookupBackfillService,
    // Under Attack 应急模式：全局每 IP 限流（内存态，重启默认关闭）
    UnderAttackService,
    // 设置 → 统计：数据库大小饼图
    DbSizeService,
    // F13：getUserStrategy 策略解析/生成/模板库
    StrategyService,
    // v0.11.1：API 密钥（机器凭证）与用户策略
    ApiKeyService,
    ApiKeyGuard,
    UserPolicyService,
    // IP 身份视图（聚合 + 绑定 + 封禁 + 标记/白名单）
    IpIdentityService,
    IpMetaService,
    KickService,
    VersionService,
    LicenseService,
    AuditService,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    // ---- 网关 ----
    SiteService,
    TlsService,
    CloudflareService,
    AcmeService,
    IdentityModuleService,
    IdentityRunnerService,
    ListenerManager,
    SystemService,
    PluginService,
    // v1.0.1 插件搜索扩展点：聚合已启用插件的 searchProvider
    PluginSearchService,
    // ---- GraphQL ----
    RulesResolver,
    CrawlerResolver,
    RewriteToolResolver,
    TrafficResolver,
    SessionsResolver,
    ConfigResolver,
    RuleGroupResolver,
    AuditResolver,
    LogResolver,
    KickResolver,
    // WAF 预设组：把预设展开成普通 block 规则，规则页可继续微调
    WafResolver,
    // WAF 访问控制黑白名单（F10.22）：CRUD/导入/受保护 IP
    WafAccessResolver,
    // IP 身份页 / DNS 页 / IP 批量管理（F9.2）
    IpIdentityResolver,
    IpBatchResolver,
    // F13：策略编辑器（解析 / 生成 / 差异 / 模板库）
    StrategyResolver,
    // v0.11.1：API 密钥 + 用户策略（控制台侧）
    ApiKeyResolver,
    UnderAttackResolver,
    DnsResolver,
    GatewayResolver,
    // RP++：Pages / Workers / 资源占用
    PageService,
    WorkerService,
    ResourceService,
    RpplusResolver,
    // v2.0.0：预览版 engine 数据面（进程生命周期 + 规则/上游同步）
    EngineService,
    // v2.0.0-a14：集群
    ClusterService,
    NodeTokenGuard,
    SlaveSyncService,
    CdnService,
    WsRuleService,
    // v2.0.0-b2 二期：WebSocket 帧级观测
    WsStatsService,
    // ---- GraphQL ----
    ClusterResolver,
    CdnResolver,
    WsStatsResolver,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(GraphqlAuthMiddleware).forRoutes(`${CONSOLE_PATH.replace(/^\//, '')}/graphql`);
  }
}
