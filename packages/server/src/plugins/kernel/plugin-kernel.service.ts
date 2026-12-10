import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ALL_PLUGINS, BUILTIN_PLUGINS, EXTERNAL_PLUGINS } from '../builtin';
import { PluginEventBus, type PluginEvent } from './event-bus';
import { HookRegistry } from './hook-registry';
import type { BuiltinPluginModule, HookPoint, PluginEventName, PluginHookApi } from './types';
import { HOOK_POINTS } from './types';

/**
 * v0.11.4 插件内核。
 *
 * 装配顺序：内置模块 → 外部协议插件 → 注册 hook / 事件订阅 → 发 `kernel:ready`。
 * 内核自身不依赖任何业务 service，避免循环依赖；业务侧通过注入内核
 * 来 run hook / emit event，从而把「插件能力」与「业务主流程」解耦。
 */
@Injectable()
export class PluginKernelService implements OnModuleInit {
  private readonly logger = new Logger(PluginKernelService.name);
  private readonly hooks = new HookRegistry();
  private readonly events = new PluginEventBus();
  private ready = false;
  /** 打点计数：hook 触发次数 / 插件自报的 key（进程内，重启清零） */
  private readonly metrics = new Map<string, number>();

  /** 交给插件 handler 的安全 API：只能发事件与打点，拿不到内核实例 */
  private readonly api: PluginHookApi = {
    emit: (name, payload = {}) => this.emit(name, payload),
    bump: (key, delta = 1) => {
      if (!key) return;
      this.metrics.set(key, (this.metrics.get(key) ?? 0) + delta);
    },
  };

  /** 插件清单（内嵌 + 外部），供 PluginService 生成 defs */
  get modules(): readonly BuiltinPluginModule[] {
    return ALL_PLUGINS;
  }

  get builtinCount(): number {
    return BUILTIN_PLUGINS.length;
  }

  get externalCount(): number {
    return EXTERNAL_PLUGINS.length;
  }

  onModuleInit(): void {
    for (const mod of ALL_PLUGINS) {
      this.hooks.registerModule(mod.id, mod.hooks);
      // 约定：模块声明 listens 的事件，内核注册一个空订阅占位，
      // 让「谁关心什么事件」在可观测性面板里可见（真实逻辑由模块自行订阅）。
      for (const name of mod.listens ?? []) {
        this.events.on(mod.id, name, () => undefined);
      }
    }
    this.ready = true;
    void this.events.emit('kernel:ready', {
      total: ALL_PLUGINS.length,
      builtin: BUILTIN_PLUGINS.length,
      external: EXTERNAL_PLUGINS.length,
    });
    this.logger.log(
      `插件内核就绪：${BUILTIN_PLUGINS.length} 个内嵌 + ${EXTERNAL_PLUGINS.length} 个外部协议插件`,
    );
  }

  /** 触发切点（业务侧调用；异常隔离，不会抛） */
  async runHook(point: HookPoint, payload: Record<string, unknown> = {}): Promise<void> {
    this.metrics.set('hook:total', (this.metrics.get('hook:total') ?? 0) + 1);
    this.metrics.set(`hook:${point}`, (this.metrics.get(`hook:${point}`) ?? 0) + 1);
    await this.hooks.run(point, payload, this.api);
  }

  /** 广播事件（插件侧调用；异常隔离，不会抛） */
  async emit(name: PluginEventName, payload: Record<string, unknown> = {}): Promise<void> {
    await this.events.emit(name, payload);
  }

  /** 可观测性快照：切点、订阅、最近事件、打点 */
  snapshot(): {
    ready: boolean;
    builtin: number;
    external: number;
    hookPoints: readonly string[];
    hooks: Array<{ point: HookPoint; plugins: string[] }>;
    events: Array<{ event: string; subscribers: string[] }>;
    recent: PluginEvent[];
    metrics: Record<string, number>;
  } {
    return {
      ready: this.ready,
      builtin: BUILTIN_PLUGINS.length,
      external: EXTERNAL_PLUGINS.length,
      hookPoints: HOOK_POINTS,
      hooks: this.hooks.snapshot(),
      events: this.events.snapshot(),
      recent: this.events.recentEvents(20),
      metrics: Object.fromEntries(this.metrics),
    };
  }
}
