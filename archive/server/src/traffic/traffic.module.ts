import { Module } from '@nestjs/common';
import { ProtocolService } from '../protocol/protocol.service';
import { CrawlerMarkCache, TrafficService } from './traffic.service';
import { DeviceIdentityService } from './device-identity.service';
import { CrawlerAutoBanService } from './crawler-autoban.service';

/**
 * 流量落库共享模块。
 * TrafficService 除了 GraphQL/代理层使用外，AuthController（控制台登录记录）也要注入；
 * AuthModule 无法访问 AppModule 的裸 providers，所以单独成模块并 export，
 * 两边 import 同一份单例（清理定时器也只会装一次）。
 * DeviceIdentityService（v0.9.0）：deviceId 绑定与身份解析，一并导出供 AppModule 使用。
 */
@Module({
  providers: [
    ProtocolService,
    TrafficService,
    DeviceIdentityService,
    CrawlerMarkCache,
    // v0.11.4 智能反爬自动封禁（直接写 BannedIp 表，避免与 AppModule 的 BannedIpService 双实例）
    CrawlerAutoBanService,
  ],
  exports: [
    ProtocolService,
    TrafficService,
    DeviceIdentityService,
    CrawlerMarkCache,
    CrawlerAutoBanService,
  ],
})
export class TrafficModule {}
