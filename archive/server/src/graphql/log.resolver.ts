import { Args, Int, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { logRing, type LogLevel } from '../common/log-buffer';
import { ConsoleLogModel, ConsoleLogPageModel } from './types';

const LEVELS = new Set(['debug', 'log', 'info', 'warn', 'error']);

/**
 * 控制台日志（只读）。数据来自进程内环形缓冲，最新在前。
 * level 传非法值时按「全部」处理，不报错——日志页不应该因为拼错参数打不开。
 */
@Resolver(() => ConsoleLogModel)
@UseGuards(JwtAuthGuard)
export class LogResolver {
  @Query(() => ConsoleLogPageModel)
  async consoleLogs(
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('offset', { type: () => Int, nullable: true }) offset?: number,
    @Args('level', { type: () => String, nullable: true }) level?: string,
  ): Promise<ConsoleLogPageModel> {
    const lv = level && LEVELS.has(level) ? (level as LogLevel) : undefined;
    const { items, total } = logRing.query(Math.min(Math.max(limit ?? 200, 1), 1000), Math.max(offset ?? 0, 0), lv);
    return { items, total, lastSeq: logRing.query(1, 0).items[0]?.seq ?? 0 };
  }

  /** 增量拉取（轮询用）：只返回 seq 之后的新日志，按时间正序 */
  @Query(() => [ConsoleLogModel])
  async consoleLogsSince(
    @Args('afterSeq', { type: () => Int }) afterSeq: number,
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
  ): Promise<ConsoleLogModel[]> {
    return logRing.since(afterSeq, Math.min(Math.max(limit ?? 200, 1), 1000));
  }
}
