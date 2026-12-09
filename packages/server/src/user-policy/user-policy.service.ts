import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { UserPolicy } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** 单条策略 JSON 上限（客户端策略是几十个键的小对象，64KB 足够） */
const MAX_POLICY_BYTES = 64 * 1024;

export interface UserPolicyView {
  id: string;
  userName: string;
  policy: Record<string, unknown>;
  policyJson: string;
  note: string | null;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertUserPolicyInput {
  userName: string;
  /** 对象或 JSON 文本都接受（外部系统多按文本传） */
  policy: unknown;
  note?: string | null;
  /** console / api / ygk */
  updatedBy?: string;
}

/**
 * 用户策略（v0.11.1）。
 *
 * 对应客户端 UserInfo.policies（UserPolicy：switch_on / switch_off / ui_off），
 * 是"这个用户被允许用什么"的最终数据。三条写入路径共用本服务：
 *   - 控制台（updatedBy=console）
 *   - API 密钥调用 /api/v1（updatedBy=api）
 *   - ygk-query 联动（updatedBy=ygk）
 *
 * 只做结构校验（必须是 JSON 对象、体积上限），不锁字段——
 * 厂商随时会加新键，强校验会让新策略写不进来。
 */
@Injectable()
export class UserPolicyService {
  private readonly logger = new Logger(UserPolicyService.name);

  constructor(private readonly prisma: PrismaService) {}

  private normalizeUserName(raw: string): string {
    const name = (raw ?? '').trim();
    if (!name) throw new BadRequestException({ status: 400, msg: '用户名不能为空', data: null });
    if (name.length > 128) throw new BadRequestException({ status: 400, msg: '用户名过长', data: null });
    return name;
  }

  /** 接受对象或 JSON 文本，统一成对象；非法输入直接 400，不做静默兜底 */
  private normalizePolicy(input: unknown): Record<string, unknown> {
    let parsed: unknown = input;
    if (typeof input === 'string') {
      const text = input.trim();
      if (!text) return {};
      if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
        throw new BadRequestException({ status: 400, msg: '策略 JSON 超过 64KB', data: null });
      }
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BadRequestException({ status: 400, msg: '策略不是合法 JSON', data: null });
      }
    }
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestException({ status: 400, msg: '策略必须是 JSON 对象', data: null });
    }
    const text = JSON.stringify(parsed);
    if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
      throw new BadRequestException({ status: 400, msg: '策略 JSON 超过 64KB', data: null });
    }
    return parsed as Record<string, unknown>;
  }

  private toView(row: UserPolicy): UserPolicyView {
    let policy: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.policyJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        policy = parsed as Record<string, unknown>;
      }
    } catch {
      /* 库里脏数据按空对象展示，不影响列表 */
    }
    return {
      id: row.id,
      userName: row.userName,
      policy,
      policyJson: row.policyJson,
      note: row.note,
      updatedBy: row.updatedBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async list(limit = 100, offset = 0, q = ''): Promise<{ items: UserPolicyView[]; total: number }> {
    const keyword = (q ?? '').trim();
    const where = keyword ? { userName: { contains: keyword } } : {};
    const [rows, total] = await Promise.all([
      this.prisma.userPolicy.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: Math.min(Math.max(limit, 1), 500),
        skip: Math.max(offset, 0),
      }),
      this.prisma.userPolicy.count({ where }),
    ]);
    return { items: rows.map((row) => this.toView(row)), total };
  }

  async get(userName: string): Promise<UserPolicyView | null> {
    const name = this.normalizeUserName(userName);
    const row = await this.prisma.userPolicy.findUnique({ where: { userName: name } });
    return row ? this.toView(row) : null;
  }

  async upsert(input: UpsertUserPolicyInput): Promise<UserPolicyView> {
    const userName = this.normalizeUserName(input.userName);
    const policy = this.normalizePolicy(input.policy);
    const policyJson = JSON.stringify(policy);
    const updatedBy = (input.updatedBy ?? 'console').trim() || 'console';
    const row = await this.prisma.userPolicy.upsert({
      where: { userName },
      create: {
        userName,
        policyJson,
        note: input.note?.trim() ? input.note.trim() : null,
        updatedBy,
      },
      update: {
        policyJson,
        note: input.note?.trim() ? input.note.trim() : null,
        updatedBy,
      },
    });
    this.logger.log(`用户策略已更新 ${userName}（${updatedBy}，${Buffer.byteLength(policyJson)} 字节）`);
    return this.toView(row);
  }

  async remove(userName: string): Promise<boolean> {
    const name = this.normalizeUserName(userName);
    const row = await this.prisma.userPolicy.findUnique({ where: { userName: name } });
    if (!row) throw new NotFoundException({ status: 404, msg: '策略不存在', data: null });
    await this.prisma.userPolicy.delete({ where: { userName: name } });
    this.logger.log(`用户策略已删除 ${name}`);
    return true;
  }
}
