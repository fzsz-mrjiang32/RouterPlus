import { UseGuards } from '@nestjs/common';
import { Args, Int, Query, Resolver } from '@nestjs/graphql';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WsConnectionModel, WsStatsModel, WsStatsService } from './ws-stats.service';

/**
 * WebSocket 观测查询（控制台侧，需登录）。
 * 二期：帧级可观测——连接数、拒绝/断开/重定向次数、帧数与字节数、opcode 分布。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class WsStatsResolver {
  constructor(private readonly stats: WsStatsService) {}

  @Query(() => WsStatsModel)
  wsStats() {
    return this.stats.stats();
  }

  @Query(() => [WsConnectionModel])
  wsConnections(@Args('limit', { type: () => Int, nullable: true }) limit?: number) {
    return this.stats.list(limit ?? 20);
  }
}
