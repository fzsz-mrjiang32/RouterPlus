import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ALL_PLUGINS } from '../builtin';
import { PluginService } from '../plugin.service';
import { CORE_SEARCH_PROVIDERS } from './core-capabilities';
import {
  SEARCH_PROVIDER_LIMIT,
  SEARCH_PROVIDER_TIMEOUT_MS,
  type SearchContext,
  type SearchHit,
  type SearchProvider,
} from './search';

/** 一个分组的聚合结果 */
export interface PluginSearchGroup {
  /** 分组 id（= provider.group） */
  group: string;
  /** 分组展示名 */
  label: string;
  /** 排序权重，小的在前 */
  weight: number;
  /** 提供该分组的插件 id（排查「这条结果是哪个插件给的」） */
  pluginId: string;
  hits: SearchHit[];
}

/**
 * 插件搜索聚合服务（v1.0.1）。
 *
 * 职责：把「已启用插件」的 searchProvider 结果汇总成若干分组返回给前端。
 *
 * 三条硬性保证：
 * 1. **单插件超时**：每个 provider 最多 800ms，超时按空结果处理。
 *    搜索面板是高频交互，任何一个插件卡住都不能让面板转圈；
 * 2. **单插件失败隔离**：抛错只丢该插件的结果，其它分组照常返回；
 * 3. **只调启用的插件**：插件被关掉后，它的资源不该再出现在搜索结果里
 *    （否则会出现「点了跳过去但页面说模块未启用」的死链）。
 */
@Injectable()
export class PluginSearchService {
  private readonly logger = new Logger(PluginSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly plugins: PluginService,
  ) {}

  /** 只读上下文：内置插件与本仓库同信任级，直接给 Prisma */
  private context(): SearchContext {
    return { db: this.prisma as unknown as SearchContext['db'] };
  }

  /**
   * 聚合检索。
   * @param rawQuery 用户输入（内核负责 trim / 小写，provider 直接按此匹配）
   * @param limit 每个分组最多返回多少条（前端按屏幕高度要，缺省取内核上限）
   */
  async search(rawQuery: string, limit?: number): Promise<PluginSearchGroup[]> {
    const query = String(rawQuery ?? '').trim().toLowerCase();
    // 空关键词不返回任何插件结果：全量列一遍既没意义又会拖慢面板首帧
    if (!query) return [];

    // 上限只能收紧不能放宽：调用方传 999 也不会让插件全表倒出
    const cap = Math.min(
      Math.max(Math.trunc(Number(limit) || SEARCH_PROVIDER_LIMIT), 1),
      SEARCH_PROVIDER_LIMIT,
    );

    // 第4条：核心能力（原内置模块的搜索）直接来自内核，不依赖插件开关；
    // 模块提供的 search 仍按启用状态过滤。两者统一走同一套超时/失败隔离契约。
    interface ProviderEntry {
      id: string;
      provider: SearchProvider;
      enabled: boolean;
    }
    const entries: ProviderEntry[] = CORE_SEARCH_PROVIDERS.map((provider) => ({
      id: 'core',
      provider,
      enabled: true,
    }));
    const moduleProviders = ALL_PLUGINS.filter((mod) => !!mod.search);
    const enabledFlags = await Promise.all(
      moduleProviders.map((mod) => this.plugins.isEnabled(mod.id).catch(() => false)),
    );
    for (let i = 0; i < moduleProviders.length; i += 1) {
      entries.push({
        id: moduleProviders[i].id,
        provider: moduleProviders[i].search!,
        enabled: enabledFlags[i],
      });
    }
    if (entries.length === 0) return [];

    const tasks = entries.map(async (entry): Promise<PluginSearchGroup | null> => {
      if (!entry.enabled) return null;
      const provider = entry.provider;
      try {
        const hits = await this.withTimeout(provider.search(query, cap, this.context()));
        if (!Array.isArray(hits) || hits.length === 0) return null;
        return {
          group: provider.group,
          label: provider.label,
          weight: provider.weight ?? 100,
          pluginId: entry.id,
          // 防御：provider 可能返回超量或结构不全的数据
          hits: hits
            .filter((h) => h && typeof h.title === 'string' && typeof h.to === 'string')
            .slice(0, cap)
            .map((h, i) => ({
              id: String(h.id ?? `${provider.group}-${i}`),
              title: h.title,
              subtitle: h.subtitle ? String(h.subtitle) : undefined,
              to: h.to,
              extra: h.extra ? String(h.extra) : undefined,
            })),
        };
      } catch (e) {
        // 静默降级：搜索是辅助功能，provider 出错不该弹错误提示
        this.logger.warn(`搜索 provider 失败（${entry.id}）：${String(e instanceof Error ? e.message : e)}`);
        return null;
      }
    });

    const groups = (await Promise.all(tasks)).filter((g): g is PluginSearchGroup => !!g && g.hits.length > 0);
    return groups.sort((a, b) => a.weight - b.weight || a.label.localeCompare(b.label, 'zh'));
  }

  /** 超时包装：超时即放弃该 provider（不取消其内部请求，但不再等待） */
  private withTimeout(result: Promise<SearchHit[]> | SearchHit[]): Promise<SearchHit[]> {
    const promise = Promise.resolve(result);
    return new Promise<SearchHit[]>((resolve, reject) => {
      const timer = setTimeout(() => resolve([]), SEARCH_PROVIDER_TIMEOUT_MS);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}
