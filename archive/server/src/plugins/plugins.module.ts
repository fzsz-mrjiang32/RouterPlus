import { Global, Module } from '@nestjs/common';
import { PluginKernelService } from './kernel/plugin-kernel.service';

/**
 * v0.11.4 插件内核模块。
 *
 * 为什么单独成模块并标 @Global：
 * - 内核要被流量落库（TrafficModule）、封禁（AppModule）、登录（AuthModule）三处调用，
 *   裸 provider 放在 AppModule 里其它模块看不见，会各自 new 一份 → 快照/打点对不上；
 * - 全局模块保证「一个进程一个内核」，插件装配、事件、打点只有一份。
 */
@Global()
@Module({
  providers: [PluginKernelService],
  exports: [PluginKernelService],
})
export class PluginsModule {}
