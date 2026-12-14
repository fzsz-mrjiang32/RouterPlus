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
/** 节流表上限：删除密钥不留残留、异常海量 key 也不让 Map 无界增长 */
const TOUCH_MAP_MAX = 2048;

/**
 * 权限清单（v0.11.1）。
 *
 * 设计原则：按"资源:动作"切，不按接口切——新增接口时复用已有权限，
 * 避免每加一个端点就多一个 scope，让运维没法判断该给哪个。
 */
/**
 * 权限目录（v0.11.6 细化）。
 *
 * 旧版只有 5 条，粒度粗到「给了 sessions:write 就等于能封任意会话」，
 * 也没法单独授权流量原文、规则开关、IP 封禁这些高风险动作。
 * 现在按「资源:动作」拆开，并用 group 分组供前端渲染成矩阵；
 * 额外支持通配：`*`（全部）、`traffic:*`（该资源全部动作）。
 */
export const API_SCOPES = [
  // ---- 会话 ----
  { id: 'sessions:read', group: 'sessions', label: '读取会话', hint: '会话列表 / 详情 / 按令牌反查' },
  { id: 'sessions:write', group: 'sessions', label: '管理会话', hint: '封禁 / 解封 / 注销会话' },
  // ---- 流量 ----
  { id: 'traffic:read', group: 'traffic', label: '读取流量', hint: '流量列表与单条记录（不含正文）' },
  { id: 'traffic:raw', group: 'traffic', label: '读取流量正文', hint: '请求 / 响应头与正文原文，含用户数据' },
  { id: 'stats:read', group: 'traffic', label: '读取统计', hint: '概览统计：请求量 / 状态码 / 流量消耗 / Top 路径' },
  // ---- 规则 ----
  { id: 'rules:read', group: 'rules', label: '读取规则', hint: '规则列表与匹配条件' },
  { id: 'rules:write', group: 'rules', label: '开关规则', hint: '启用 / 停用规则（不提供删除，避免误删线上策略）' },
  // ---- 安全 ----
  { id: 'ipban:read', group: 'security', label: '读取 IP 封禁', hint: '封禁列表与到期时间' },
  { id: 'ipban:write', group: 'security', label: '管理 IP 封禁', hint: '新增 / 解除封禁，支持 CIDR 网段' },
  { id: 'waf:read', group: 'security', label: '读取 WAF', hint: '黑白名单与地域规则' },
  { id: 'waf:write', group: 'security', label: '开关 WAF 规则', hint: '启用 / 停用单条 WAF 规则' },
  // ---- 站点与插件 ----
  { id: 'sites:read', group: 'gateway', label: '读取站点', hint: '站点列表、端口、上游地址' },
  { id: 'plugins:read', group: 'gateway', label: '读取插件', hint: '插件清单、启用状态与配置项' },
  // ---- 系统 ----
  { id: 'audit:read', group: 'system', label: '读取审计', hint: '控制台操作审计日志' },
  { id: 'config:read', group: 'system', label: '读取配置', hint: '端口 / 保留策略 / OTA 源等非敏感配置' },
  { id: 'system:read', group: 'system', label: '读取系统信息', hint: '版本、运行时长、构建号' },
  // ---- 用户策略 ----
  { id: 'policy:read', group: 'policy', label: '读取用户策略', hint: '按用户名读取策略 JSON' },
  { id: 'policy:write', group: 'policy', label: '写入用户策略', hint: '新增 / 覆盖 / 删除用户策略（ygk-query 联动用）' },
] as const;

export type ApiScope = (typeof API_SCOPES)[number]['id'];
export const API_SCOPE_IDS: string[] = API_SCOPES.map((s) => s.id);

/**
 * 权限匹配：支持 `*` 与 `资源:*` 通配。
 * 例：授予 `traffic:*` 可通过 traffic:read / traffic:raw 的校验。
 */
export function scopeAllows(granted: readonly string[], required: string): boolean {
  for (const g of granted) {
    if (g === '*' || g === required) return true;
    if (g.endsWith(':*') && required.startsWith(g.slice(0, -1))) return true;
  }
  return false;
}

/** 通配权限：`*` 或 `资源:*`（资源名必须已在目录里，避免写错成静默无效） */
const WILDCARD_RE = /^([a-z][a-z0-9]*):\*$/;

/** 权限位是否合法：目录内的精确权限，或合法通配 */
export function isValidScope(id: string): boolean {
  const v = String(id ?? '').trim();
  if (!v) return false;
  if (API_SCOPE_IDS.includes(v)) return true;
  if (v === '*') return true;
  const m = WILDCARD_RE.exec(v);
  return !!m && API_SCOPE_IDS.some((s) => s.startsWith(`${m[1]}:`));
}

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
    const scopes = [...new Set((input.scopes ?? []).map((s) => String(s).trim()).filter(isValidScope))];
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
    this.touchedAt.delete(id); // 不留已删除密钥的节流残留
    this.logger.log(`删除 API 密钥 ${id}`);
    return true;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ApiKeyView> {
    const row = await this.prisma.apiKey.update({ where: { id }, data: { enabled } });
    return this.toView(row);
  }

  /** v0.11.6：改权限（老密钥不用删了重建） */
  async setScopes(id: string, scopes: string[]): Promise<ApiKeyView> {
    const cleaned = Array.from(new Set((scopes ?? []).map((s) => String(s).trim()).filter(Boolean)));
    // 写错权限位宁可报错：静默丢弃会让调用方以为拿到了权限，实际 403
    const invalid = cleaned.filter((s) => !isValidScope(s));
    if (invalid.length > 0) {
      throw new BadRequestException({ status: 400, msg: `未知权限：${invalid.join(', ')}`, data: null });
    }
    if (cleaned.length === 0) {
      throw new BadRequestException({ status: 400, msg: '至少选择一个权限', data: null });
    }
    const row = await this.prisma.apiKey.update({
      where: { id },
      data: { scopes: toJsonText(cleaned) },
    });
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
    // 有界化：淘汰最早的条目，避免海量不同 key 使节流表无界增长
    if (!this.touchedAt.has(id) && this.touchedAt.size >= TOUCH_MAP_MAX) {
      const oldest = this.touchedAt.keys().next().value;
      if (oldest !== undefined) this.touchedAt.delete(oldest);
    }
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
