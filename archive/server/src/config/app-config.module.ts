import { Global, Module } from '@nestjs/common';
import { AppConfigService } from './app-config.service';
import { BackupService } from './backup.service';

/**
 * 全局共享配置模块。
 *
 * AppConfigService 被多处注入：AppModule 内的 GraphQL resolver / OTA / CORS，
 * 以及 AuthModule 内的 AuthController（登录时读 cookieSecure）。
 * Nest 模块间 provider 不共享，所以像 PrismaModule 一样做成 @Global，
 * 保证全进程同一单例——配置缓存与 trustedProxies 热同步都不会出现两份状态。
 */
@Global()
@Module({
  providers: [AppConfigService, BackupService],
  exports: [AppConfigService, BackupService],
})
export class AppConfigModule {}
