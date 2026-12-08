import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface PluginFieldDef {
  key: string;
  /** 中文标签；前端按 i18n 键覆盖，缺省直接用 */
  label: string;
  type: 'boolean' | 'number' | 'string' | 'select';
  hint?: string;
  min?: number;
  max?: number;
  options?: Array<{ value: string | number; label: string }>;
  default?: unknown;
}

export interface PluginDef {
  id: string;
  name: string;
  version: string;
  description: string;
  /** 能力标签：identity / dns / certificate / proxy */
  capabilities: string[];
  defaultEnabled: boolean;
  defaultConfig: Record<string, unknown>;
  /** 配置表单字段（UI 渲染依据，避免让用户手写 JSON） */
  fields: PluginFieldDef[];
}

/**
 * 编译期插件清单。
 * 这里声明能力与默认配置，实际逻辑由对应 service 实现；
 * 运行期只控制"启用/禁用"，不做动态 require（保证 OTA 包可预测）。
 */
export const PLUGIN_DEFS: PluginDef[] = [
  {
    id: 'identity.boeyu',
    name: 'boeyu 协议解析',
    version: '1.1.0',
    description: '从登录 / 策略下发响应中解析用户名、deviceKey、token，建立身份映射',
    capabilities: ['identity'],
    defaultEnabled: true,
    defaultConfig: { parseLogin: true, parseStrategy: true, ttlHours: 12 },
    fields: [
      { key: 'parseLogin', label: '解析登录响应', type: 'boolean', hint: '从登录接口响应中提取用户名 / deviceKey / token' },
      { key: 'parseStrategy', label: '解析策略下发', type: 'boolean', hint: '策略接口返回的用户组信息也写入身份映射' },
      { key: 'ttlHours', label: '身份缓存（小时）', type: 'number', min: 1, max: 168, hint: '超过该时长未再出现则视为离线' },
    ],
  },
  {
    id: 'dns.cloudflare',
    name: 'Cloudflare DNS',
    version: '1.0.0',
    description: '管理域名 A 记录、为 ACME 写入 TXT 记录（Zone:Read + DNS:Edit）',
    capabilities: ['dns'],
    defaultEnabled: true,
    defaultConfig: { defaultProxied: false, defaultTtl: 300 },
    fields: [
      { key: 'defaultProxied', label: '默认开启云代理', type: 'boolean', hint: '新建 A/AAAA/CNAME 记录时默认打开橙色云' },
      {
        key: 'defaultTtl',
        label: '默认 TTL',
        type: 'select',
        options: [
          { value: 60, label: '1 分钟' },
          { value: 300, label: '5 分钟' },
          { value: 3600, label: '1 小时' },
          { value: 86400, label: '1 天' },
        ],
      },
    ],
  },
  {
    id: 'cert.letsencrypt',
    name: "Let's Encrypt 自动签发",
    version: '1.0.0',
    description: 'DNS-01 校验，支持通配符，30 天内自动续期',
    capabilities: ['certificate'],
    defaultEnabled: true,
    defaultConfig: { directory: 'production', renewBeforeDays: 30 },
    fields: [
      {
        key: 'directory',
        label: 'ACME 环境',
        type: 'select',
        options: [
          { value: 'production', label: '生产（正式证书）' },
          { value: 'staging', label: '测试（不受信任）' },
        ],
        hint: '测试环境适合先验证 DNS/HTTP-01 链路，避免触发正式环境频率限制',
      },
      { key: 'renewBeforeDays', label: '提前续期（天）', type: 'number', min: 1, max: 90 },
    ],
  },
  {
    id: 'security.ipban',
    name: 'IP 封禁',
    version: '1.1.0',
    description: '命中黑名单的客户端 IP 按方式处置（丢弃连接 999 / 返回 403），封禁访问记录在流量页（默认隐藏可筛选）。封禁始终生效，不受此开关影响',
    capabilities: ['security'],
    defaultEnabled: true,
    defaultConfig: {},
    fields: [],
  },
  {
    id: 'gateway.multisite',
    name: '多站点转发',
    version: '1.0.0',
    description: '按端口 + 域名分发到不同上游，支持 SNI 证书',
    capabilities: ['proxy'],
    defaultEnabled: true,
    defaultConfig: {},
    fields: [],
  },
];

@Injectable()
export class PluginService implements OnModuleInit {
  private readonly logger = new Logger(PluginService.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    for (const def of PLUGIN_DEFS) {
      await this.prisma.plugin.upsert({
        where: { id: def.id },
        update: { name: def.name, version: def.version, note: def.description },
        create: {
          id: def.id,
          name: def.name,
          version: def.version,
          enabled: def.defaultEnabled,
          config: JSON.stringify(def.defaultConfig),
          note: def.description,
        },
      });
    }
    this.logger.log(`插件清单已同步：${PLUGIN_DEFS.length} 个`);
  }

  def(id: string): PluginDef | undefined {
    return PLUGIN_DEFS.find((d) => d.id === id);
  }

  async list() {
    const rows = await this.prisma.plugin.findMany();
    return PLUGIN_DEFS.map((def) => {
      const row = rows.find((r) => r.id === def.id);
      return {
        ...def,
        enabled: row?.enabled ?? def.defaultEnabled,
        config: row?.config ?? JSON.stringify(def.defaultConfig),
        configSchema: JSON.stringify(def.fields ?? []),
        note: row?.note ?? def.description,
      };
    });
  }

  async isEnabled(id: string): Promise<boolean> {
    const row = await this.prisma.plugin.findUnique({ where: { id } });
    if (!row) return PLUGIN_DEFS.find((d) => d.id === id)?.defaultEnabled ?? false;
    return row.enabled;
  }

  async toggle(id: string, enabled: boolean) {
    const def = this.def(id);
    if (!def) throw new Error(`未知插件 ${id}`);
    await this.prisma.plugin.upsert({
      where: { id },
      update: { enabled },
      create: {
        id,
        name: def.name,
        version: def.version,
        enabled,
        config: JSON.stringify(def.defaultConfig),
        note: def.description,
      },
    });
    return this.list();
  }

  async saveConfig(id: string, config: string) {
    const def = this.def(id);
    if (!def) throw new Error(`未知插件 ${id}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(config || '{}');
    } catch {
      throw new Error('配置必须是合法 JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('配置必须是 JSON 对象');
    await this.prisma.plugin.upsert({
      where: { id },
      update: { config: JSON.stringify(parsed) },
      create: {
        id,
        name: def.name,
        version: def.version,
        enabled: def.defaultEnabled,
        config: JSON.stringify(parsed),
        note: def.description,
      },
    });
    return this.list();
  }
}
