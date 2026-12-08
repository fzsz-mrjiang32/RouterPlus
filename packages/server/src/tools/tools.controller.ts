import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { buildDrafts, type DraftRule, type Flow } from './mitm2rules';

@Controller('tools')
@UseGuards(JwtAuthGuard)
export class ToolsController {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 前端"从抓包生成规则"：取最近 N 条 JSON 响应，按 path 聚合成规则草稿返回，
   * 由用户确认后走 createRule 写入（不直接落库，避免误伤真实流量）。
   */
  @Post('mitm2rules')
  async drafts(@Body() body: { limit?: number }): Promise<{ items: DraftRule[] }> {
    const limit = Math.min(Math.max(body?.limit ?? 300, 1), 1000);
    const logs = await this.prisma.trafficLog.findMany({
      where: { bodyIsBinary: false, respBody: { not: null } },
      orderBy: { ts: 'desc' },
      take: limit,
      select: { method: true, path: true, respBody: true, contentType: true, ts: true },
    });

    // 同一 path 只保留最新一条，避免重复样本
    const seen = new Set<string>();
    const flows: Flow[] = [];
    for (const log of logs) {
      if (seen.has(log.path)) continue;
      if (!(log.contentType ?? '').toLowerCase().includes('json')) continue;
      seen.add(log.path);
      flows.push({
        method: log.method,
        path: log.path,
        respBody: log.respBody ?? '',
        contentType: log.contentType ?? 'application/json',
      });
    }

    return { items: buildDrafts(flows) };
  }
}
