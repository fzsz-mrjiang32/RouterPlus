import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const CF_API = 'https://api.cloudflare.com/client/v4';

export interface CfZone {
  id: string;
  name: string;
  /** active / pending / moved …（verifyToken 走的老接口可能没有，这里给默认值） */
  status?: string;
}

/** 对外的 DNS 记录形态：ttl=1 表示 Cloudflare 的 Auto */
export interface CfRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  modifiedOn: string | null;
}

/** Cloudflare 原始记录（snake_case），只在 service 内部使用 */
interface CfRawRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
  modified_on?: string | null;
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** 原始记录 → 统一形态（缺字段给安全默认值） */
function toCfRecord(raw: CfRawRecord): CfRecord {
  return {
    id: raw.id,
    type: String(raw.type ?? '').toUpperCase(),
    name: raw.name,
    content: raw.content,
    ttl: typeof raw.ttl === 'number' ? raw.ttl : 1,
    proxied: raw.proxied === true,
    modifiedOn: raw.modified_on ?? null,
  };
}

/**
 * Cloudflare API 客户端（Zone:Read + DNS:Edit 权限的 API Token）。
 *
 * 两套入口：
 * - 账号维度（listZones / listRecords / upsertRecord / deleteRecord）：入参是 DnsAccount.id，
 *   token 由数据库按 id 取出，明文永不出网；
 * - token 维度（verifyToken / resolveZoneId / findRecordsByName / upsertA / createTxt /
 *   deleteRecordQuiet）：供签发流程与"测试 Token"使用。
 */
@Injectable()
export class CloudflareService {
  private readonly logger = new Logger(CloudflareService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${CF_API}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: CfEnvelope<T> | null = null;
    try {
      json = JSON.parse(text) as CfEnvelope<T>;
    } catch {
      throw new CloudflareError(`Cloudflare 返回非 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`, res.status);
    }
    if (!res.ok || !json.success) {
      const err = json.errors?.[0];
      throw new CloudflareError(err?.message ?? `Cloudflare HTTP ${res.status}`, res.status, err?.code);
    }
    return json.result;
  }

  /**
   * 按账号 id 取 API Token。
   * 找不到账号时抛 404，调用方（resolver）会把它变成 GraphQL 错误；
   * 日志里绝不打印 token 本身。
   */
  private async tokenOf(accountId: string): Promise<string> {
    const id = typeof accountId === 'string' ? accountId.trim() : '';
    if (!id) throw new CloudflareError('DNS 账号不能为空', 400);
    const account = await this.prisma.dnsAccount.findUnique({ where: { id }, select: { apiToken: true } });
    if (!account?.apiToken) throw new CloudflareError(`DNS 账号 ${id} 不存在或未配置 API Token`, 404);
    return account.apiToken;
  }

  // ---------------- token 维度 ----------------

  /** 校验 token 并返回可见 zone，用户填 token 后点"测试"即调它 */
  async verifyToken(token: string): Promise<CfZone[]> {
    if (!token.trim()) throw new CloudflareError('API Token 为空', 400);
    return this.call<CfZone[]>(token, '/zones?per_page=50');
  }

  /** 按域名反查 zone（取最长后缀匹配，example.co.uk 这类也正确） */
  async resolveZoneId(token: string, domain: string): Promise<string> {
    const labels = domain.toLowerCase().split('.').filter(Boolean);
    for (let i = 0; i < labels.length - 1; i++) {
      const candidate = labels.slice(i).join('.');
      const zones = await this.call<CfZone[]>(token, `/zones?name=${encodeURIComponent(candidate)}`);
      if (zones.length > 0) return zones[0].id;
    }
    throw new CloudflareError(`Cloudflare 账号下找不到 ${domain} 所属的 zone`, 404);
  }

  /** 按名称 + 类型查记录（同名同类型只保留一条，供 upsertA 使用） */
  async findRecordsByName(token: string, zoneId: string, name: string, type?: string): Promise<CfRecord[]> {
    const q = new URLSearchParams({ name, per_page: '100' });
    if (type) q.set('type', type);
    const rows = await this.call<CfRawRecord[]>(token, `/zones/${zoneId}/dns_records?${q.toString()}`);
    return rows.map(toCfRecord);
  }

  /** 建或改 A 记录（同名同类型只保留一条） */
  async upsertA(
    token: string,
    zoneId: string,
    name: string,
    ip: string,
    opts: { proxied?: boolean; ttl?: number } = {},
  ): Promise<CfRecord> {
    const body = JSON.stringify({
      type: 'A',
      name,
      content: ip,
      ttl: opts.ttl ?? 300,
      proxied: opts.proxied ?? false,
    });
    const existing = await this.findRecordsByName(token, zoneId, name, 'A');
    if (existing.length > 0) {
      const raw = await this.call<CfRawRecord>(token, `/zones/${zoneId}/dns_records/${existing[0].id}`, {
        method: 'PUT',
        body,
      });
      return toCfRecord(raw);
    }
    const raw = await this.call<CfRawRecord>(token, `/zones/${zoneId}/dns_records`, { method: 'POST', body });
    return toCfRecord(raw);
  }

  async createTxt(token: string, zoneId: string, name: string, value: string): Promise<CfRecord> {
    const body = JSON.stringify({ type: 'TXT', name, content: value, ttl: 60 });
    const raw = await this.call<CfRawRecord>(token, `/zones/${zoneId}/dns_records`, { method: 'POST', body });
    return toCfRecord(raw);
  }

  /** 清理阶段用：失败只告警，绝不阻塞签发流程 */
  async deleteRecordQuiet(token: string, zoneId: string, recordId: string): Promise<void> {
    try {
      await this.call<unknown>(token, `/zones/${zoneId}/dns_records/${recordId}`, { method: 'DELETE' });
    } catch (e) {
      this.logger.warn(`删除 DNS 记录失败 ${recordId}: ${String(e)}`);
    }
  }

  // ---------------- 账号维度（控制台 DNS 页使用） ----------------

  /** 账号下可见的所有 zone */
  async listZones(accountId: string): Promise<Array<{ id: string; name: string; status: string }>> {
    const token = await this.tokenOf(accountId);
    const rows = await this.call<CfZone[]>(token, '/zones?per_page=100');
    return rows.map((z) => ({ id: z.id, name: z.name, status: z.status ?? 'active' }));
  }

  /** zone 下全部记录（一次取 500 条，控制台够用） */
  async listRecords(accountId: string, zoneId: string): Promise<CfRecord[]> {
    if (!zoneId?.trim()) throw new CloudflareError('zoneId 不能为空', 400);
    const token = await this.tokenOf(accountId);
    const rows = await this.call<CfRawRecord[]>(token, `/zones/${zoneId}/dns_records?per_page=500`);
    return rows.map(toCfRecord);
  }

  /** 有 id 走 PUT 覆盖，无 id 走 POST 新建；错误信息带 Cloudflare 的 errors[0].message */
  async upsertRecord(
    accountId: string,
    zoneId: string,
    rec: { type: string; name: string; content: string; ttl?: number; proxied?: boolean; id?: string },
  ): Promise<CfRecord> {
    if (!zoneId?.trim()) throw new CloudflareError('zoneId 不能为空', 400);
    const token = await this.tokenOf(accountId);
    const type = String(rec.type ?? '').toUpperCase();
    const body: Record<string, unknown> = {
      type,
      name: rec.name,
      content: rec.content,
      ttl: typeof rec.ttl === 'number' ? rec.ttl : 1,
    };
    // 只有 A/AAAA/CNAME 支持代理开关，其它类型传了会被 CF 拒绝
    if (type === 'A' || type === 'AAAA' || type === 'CNAME') body.proxied = rec.proxied === true;
    const payload = JSON.stringify(body);
    if (rec.id) {
      const raw = await this.call<CfRawRecord>(token, `/zones/${zoneId}/dns_records/${rec.id}`, {
        method: 'PUT',
        body: payload,
      });
      return toCfRecord(raw);
    }
    const raw = await this.call<CfRawRecord>(token, `/zones/${zoneId}/dns_records`, {
      method: 'POST',
      body: payload,
    });
    return toCfRecord(raw);
  }

  /** 删除记录：失败向上抛（界面要看到具体原因），不做静默清理 */
  async deleteRecord(accountId: string, zoneId: string, recordId: string): Promise<void> {
    if (!zoneId?.trim() || !recordId?.trim()) throw new CloudflareError('zoneId / recordId 不能为空', 400);
    const token = await this.tokenOf(accountId);
    await this.call<unknown>(token, `/zones/${zoneId}/dns_records/${recordId}`, { method: 'DELETE' });
  }

  /** 探测本机公网 IP（用于自动 A 记录） */
  async detectPublicIp(): Promise<string | null> {
    const endpoints = ['https://api.ipify.org?format=json', 'https://api.cloudflare.com/cdn-cgi/trace'];
    for (const url of endpoints) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
        const text = await res.text();
        if (url.includes('ipify')) {
          const ip = (JSON.parse(text) as { ip?: string }).ip;
          if (ip) return ip;
        } else {
          const line = text.split('\n').find((l) => l.startsWith('ip='));
          if (line) return line.slice(3).trim();
        }
      } catch {
        /* 换下一个 */
      }
    }
    return null;
  }
}
