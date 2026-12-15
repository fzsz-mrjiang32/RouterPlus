import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { redactObject } from '../common/redact';
import { toJsonText } from '../common/json-field';

export interface AuditInput {
  action: string;
  target?: string | null;
  operator: string;
  sourceIp?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * 审计落库。所有写入都经过这里，异常一律吞掉——
 * 审计失败不能让已经成功的业务操作回滚或报错。
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: AuditInput): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: String(input.action ?? '').slice(0, 120) || 'unknown',
          target: input.target ? String(input.target).slice(0, 255) : null,
          operator: String(input.operator ?? 'unknown').slice(0, 120),
          sourceIp: input.sourceIp ? String(input.sourceIp).slice(0, 64) : null,
          detail: toJsonText(redactObject(input.detail ?? {})),
        },
      });
    } catch (e) {
      this.logger.warn(`审计写入失败: ${String(e)}`);
    }
  }
}
