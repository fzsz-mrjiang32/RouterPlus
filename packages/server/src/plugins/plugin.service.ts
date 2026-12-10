import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ALL_PLUGINS } from './builtin';
import { PluginKernelService } from './kernel/plugin-kernel.service';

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
  /** v0.11.6：内嵌（随包分发）还是外部协议插件；前端据此打标 */
  builtin: boolean;
  /** v0.11.6：该插件注册了哪些切点（内核快照里也能看到，前端直接展示更直观） */
  hooks: string[];
  /** v0.11.6：该插件关心的事件 */
  listens: string[];
}

/**
 * 插件清单由内核模块表生成（v0.11.4）。
 *
 * 过去这里是手写的 5 个对象，与 builtin 模块各维护一份，改字段容易漏。
 * 现在唯一事实来源是 `plugins/builtin`：内嵌模块 + 外部协议插件。
 */
export const PLUGIN_DEFS: PluginDef[] = ALL_PLUGINS.map((mod) => ({
  id: mod.id,
  name: mod.name,
  version: mod.version,
  description: mod.description,
  capabilities: mod.capabilities,
  defaultEnabled: mod.defaultEnabled,
  defaultConfig: mod.defaultConfig,
  fields: mod.ui,
  builtin: !mod.external,
  hooks: Object.keys(mod.hooks ?? {}),
  listens: [...(mod.listens ?? [])],
}));

@Injectable()
export class PluginService implements OnModuleInit {
  private readonly logger = new Logger(PluginService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly kernel: PluginKernelService,
  ) {}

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
    this.logger.log(
      `插件清单已同步：${PLUGIN_DEFS.length} 个（内嵌 ${this.kernel.builtinCount} + 外部 ${this.kernel.externalCount}）`,
    );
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
    // v0.11.4：插件启停通过事件总线广播，其他插件/内核可观测
    void this.kernel.emit('plugin:toggled', { id, enabled });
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
