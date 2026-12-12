import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ALL_PLUGINS, BUILTIN_PLUGINS, EXTERNAL_PLUGINS } from '../builtin';
import { PluginEventBus, type PluginEvent } from './event-bus';
import { HookRegistry } from './hook-registry';
import { CORE_HOOKS } from './core-capabilities';
import type { BuiltinPluginModule, HookPoint, ModuleCapability, PluginEventName, PluginHookApi } from './types';
import { HOOK_POINTS, MODULE_CAPABILITIES } from './types';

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

  /**
   * 第4条：能力查询——某能力当前是否由已装配的模块提供。
   * 主干/前端只认能力 key，不认插件 id；删除模块即能力消失，无残留功能。
   */
  provides(capability: ModuleCapability): boolean {
    return ALL_PLUGINS.some((mod) => (mod.provides ?? []).includes(capability));
  }

  /** 当前全部可用能力（去重） */
  capabilities(): ModuleCapability[] {
    const installed = new Set<ModuleCapability>();
    for (const mod of ALL_PLUGINS) for (const cap of mod.provides ?? []) installed.add(cap);
    return [...installed];
  }

  onModuleInit(): void {
    // 第4条：核心能力（原 6 个「内置模块」的打点）直接注册进内核，不再伪装成插件
    for (const core of CORE_HOOKS) this.hooks.registerModule(core.id, core.hooks);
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
      core: CORE_HOOKS.length,
      capabilities: this.capabilities(),
    });
    this.logger.log(
      `插件内核就绪：${CORE_HOOKS.length} 项核心能力 + ${ALL_PLUGINS.length} 个模块（${this.capabilities().join(', ') || '无'}）`,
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
    /** 第4条：当前装配的模块提供的能力清单 */
    capabilities: ModuleCapability[];
    /** 全部已知能力（用于前端展示「已装配 / 未装配」） */
    allCapabilities: readonly ModuleCapability[];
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
      capabilities: this.capabilities(),
      allCapabilities: MODULE_CAPABILITIES,
      hooks: this.hooks.snapshot(),
      events: this.events.snapshot(),
      recent: this.events.recentEvents(20),
      metrics: Object.fromEntries(this.metrics),
    };
  }
}
