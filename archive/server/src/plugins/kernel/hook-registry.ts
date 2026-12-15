import { Logger } from '@nestjs/common';
import type { HookContext, HookHandler, HookPoint, PluginHookApi } from './types';
import { HOOK_POINTS } from './types';

/** 没传 api 时的兜底：hook 只做观察，缺 api 也不能让 handler 崩 */
const NOOP_API: PluginHookApi = {
  emit: () => Promise.resolve(),
  bump: () => undefined,
};

/**
 * v0.11.4 hook 注册表。
 *
 * 约定：
 * - 同一插件在同一切点只保留一个处理函数（重复注册后者覆盖，避免热更新堆叠）；
 * - 执行按注册顺序串行；任一 handler 抛错只记日志并继续，**绝不打断业务主流程**
 *   （插件是增强，不是关键路径）；
 * - run() 永远 resolve，调用方不需要 try/catch。
 */
export class HookRegistry {
  private readonly logger = new Logger(HookRegistry.name);
  private readonly handlers = new Map<HookPoint, Map<string, HookHandler>>();

  /** 注册（pluginId + point 唯一） */
  register(pluginId: string, point: HookPoint, handler: HookHandler): void {
    if (!HOOK_POINTS.includes(point)) {
      this.logger.warn(`忽略未知切点 ${point}（插件 ${pluginId}）`);
      return;
    }
    const slot = this.handlers.get(point) ?? new Map<string, HookHandler>();
    slot.set(pluginId, handler);
    this.handlers.set(point, slot);
  }

  /** 按模块声明的 hooks 批量注册 */
  registerModule(pluginId: string, hooks: Partial<Record<HookPoint, HookHandler>> | undefined): void {
    if (!hooks) return;
    for (const [point, handler] of Object.entries(hooks)) {
      if (typeof handler === 'function') this.register(pluginId, point as HookPoint, handler);
    }
  }

  /** 执行某切点的全部处理函数；异常隔离，永远不抛 */
  async run(point: HookPoint, payload: Record<string, unknown>, api: PluginHookApi = NOOP_API): Promise<void> {
    const slot = this.handlers.get(point);
    if (!slot || slot.size === 0) return;
    for (const [pluginId, handler] of slot) {
      const ctx: HookContext = { pluginId, payload, at: Date.now() };
      try {
        await handler(ctx, api);
      } catch (e) {
        this.logger.warn(`插件 ${pluginId} 在 ${point} 执行失败（已忽略）: ${String(e)}`);
      }
    }
  }

  /** 可观测性：每个切点挂了哪些插件 */
  snapshot(): Array<{ point: HookPoint; plugins: string[] }> {
    return HOOK_POINTS.map((point) => ({
      point,
      plugins: Array.from(this.handlers.get(point)?.keys() ?? []),
    }));
  }
}
