import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ApiKey } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { parseStringArray, toJsonText } from '../common/json-field';

/** 密钥前缀：一眼能看出是本系统签发的机器凭证 */
export const API_KEY_PREFIX = 'npk_';
/** 列表里露出的前缀长度（npk_ + 8 位） */
const DISPLAY_PREFIX_LEN = 12;
/** lastUsedAt 写库节流：同一密钥 60 秒内只写一次 */
const TOUCH_THROTTLE_MS = 60_000;

/**
 * 权限清单（v0.11.1）。
 *
 * 设计原则：按"资源:动作"切，不按接口切——新增接口时复用已有权限，
 * 避免每加一个端点就多一个 scope，让运维没法判断该给哪个。
 */
export const API_SCOPES = [
  { id: 'sessions:read', label: '读取会话', hint: '会话列表 / 详情 / 令牌绑定状态' },
  { id: 'sessions:write', label: '管理会话', hint: '封禁 / 解封 / 注销会话' },
  { id: 'traffic:read', label: '读取流量', hint: '最近流量记录（不含原文下载）' },
  { id: 'policy:read', label: '读取用户策略', hint: '按用户名读取策略 JSON' },
  { id: 'policy:write', label: '写入用户策略', hint: '新增 / 覆盖 / 删除用户策略（ygk-query 联动用）' },
] as const;

export type ApiScope = (typeof API_SCOPES)[number]['id'];
export const API_SCOPE_IDS: string[] = API_SCOPES.map((s) => s.id);

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  enabled: boolean;
  note: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  /** 是否已过期（前端直接展示，不用自己算） */
  expired: boolean;
}

export interface CreateApiKeyInput {
  name: string;
  scopes: string[];
  note?: string | null;
  /** 有效期天数；空 / 0 = 永久 */
  expiresInDays?: number | null;
}

/**
 * API 密钥服务。
 *
 * - 明文只在 create 时返回一次，库里只有 sha256；
 * - 校验走 prefix 定位 + 定长比较（timingSafeEqual），避免按哈希全表扫；
 * - 禁用 / 过期 / 删除三态都在 verify 里拦掉，调用方拿不到失效密钥。
 */
@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);
  private readonly touchedAt = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  /** 生成密钥：npk_ + 40 位 hex（160bit 随机） */
  private generate(): { raw: string; prefix: string; hash: string } {
    const raw = `${API_KEY_PREFIX}${randomBytes(20).toString('hex')}`;
    return { raw, prefix: raw.slice(0, DISPLAY_PREFIX_LEN), hash: this.hash(raw) };
  }

  private hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private toView(row: ApiKey): ApiKeyView {
    const scopes = parseStringArray(row.scopes);
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      scopes,
      enabled: row.enabled,
      note: row.note,
      lastUsedAt: row.lastUsedAt,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      expired: !!row.expiresAt && row.expiresAt.getTime() <= Date.now(),
    };
  }

  async list(): Promise<ApiKeyView[]> {
    const rows = await this.prisma.apiKey.findMany({ orderBy: { createdAt: 'desc' } });
    return rows.map((row) => this.toView(row));
  }

  async create(input: CreateApiKeyInput): Promise<{ key: string; view: ApiKeyView }> {
    const name = (input.name ?? '').trim();
    if (!name) throw new BadRequestException({ status: 400, msg: '密钥名称不能为空', data: null });
    const scopes = [...new Set((input.scopes ?? []).filter((s) => API_SCOPE_IDS.includes(s)))];
    if (scopes.length === 0) {
      throw new BadRequestException({ status: 400, msg: '至少选择一个权限', data: null });
    }
    const days = input.expiresInDays ?? null;
    const expiresAt = days && days > 0 ? new Date(Date.now() + days * 86_400_000) : null;

    const { raw, prefix, hash } = this.generate();
    const row = await this.prisma.apiKey.create({
      data: {
        name,
        prefix,
        keyHash: hash,
        scopes: toJsonText(scopes),
        note: input.note?.trim() ? input.note.trim() : null,
        expiresAt,
      },
    });
    this.logger.log(`新建 API 密钥 ${name}（${prefix}…，权限 ${scopes.join(',')}）`);
    return { key: raw, view: this.toView(row) };
  }

  async remove(id: string): Promise<boolean> {
    await this.prisma.apiKey.delete({ where: { id } });
    this.logger.log(`删除 API 密钥 ${id}`);
    return true;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ApiKeyView> {
    const row = await this.prisma.apiKey.update({ where: { id }, data: { enabled } });
    return this.toView(row);
  }

  /**
   * 校验密钥。
   * 返回 null 表示无效（不存在 / 已禁用 / 已过期），调用方统一按 401 处理，
   * 不区分具体原因，避免给爆破者提供枚举信息。
   */
  async verify(raw: string | null | undefined): Promise<ApiKeyView | null> {
    const key = (raw ?? '').trim();
    if (!key.startsWith(API_KEY_PREFIX) || key.length < 20) return null;
    const prefix = key.slice(0, DISPLAY_PREFIX_LEN);
    const row = await this.prisma.apiKey.findUnique({ where: { prefix } });
    if (!row || !row.enabled) return null;
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;

    const expected = Buffer.from(row.keyHash, 'hex');
    const actual = Buffer.from(this.hash(key), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    this.touch(row.id);
    return this.toView(row);
  }

  /** 记录最近使用时间（节流，失败不影响鉴权结论） */
  private touch(id: string): void {
    const now = Date.now();
    const last = this.touchedAt.get(id) ?? 0;
    if (now - last < TOUCH_THROTTLE_MS) return;
    this.touchedAt.set(id, now);
    void this.prisma.apiKey
      .update({ where: { id }, data: { lastUsedAt: new Date(now) } })
      .catch(() => undefined);
  }

  async get(id: string): Promise<ApiKeyView> {
    const row = await this.prisma.apiKey.findUnique({ where: { id } });
    if (!row) throw new NotFoundException({ status: 404, msg: '密钥不存在', data: null });
    return this.toView(row);
  }
}
