import { Logger } from '@nestjs/common';
import type { PluginEventName } from './types';

export interface PluginEvent {
  name: PluginEventName;
  payload: Record<string, unknown>;
  at: number;
}

type Listener = (event: PluginEvent) => void | Promise<void>;

/** 事件环形缓冲上限：只用于「最近事件」排障展示，不持久化 */
const RECENT_LIMIT = 50;

/**
 * v0.11.4 插件事件总线。
 *
 * 用途：插件之间不直接互相 import，而是发事件（如 `ban:applied`），
 * 关心的插件自行订阅。与 hook 的区别：
 * - hook 是**业务主流程的固定切点**，由内核在确定位置触发；
 * - event 是**插件之间的一对多广播**，谁发谁收由插件自行约定。
 *
 * 与 hook 一样：监听器异常只记日志，绝不影响发布方。
 */
export class PluginEventBus {
  private readonly logger = new Logger(PluginEventBus.name);
  private readonly listeners = new Map<PluginEventName, Map<string, Listener>>();
  private readonly recent: PluginEvent[] = [];

  /** 订阅（subscriberId + event 唯一） */
  on(subscriberId: string, name: PluginEventName, listener: Listener): void {
    const slot = this.listeners.get(name) ?? new Map<string, Listener>();
    slot.set(subscriberId, listener);
    this.listeners.set(name, slot);
  }

  /** 广播；永远不抛 */
  async emit(name: PluginEventName, payload: Record<string, unknown> = {}): Promise<void> {
    const event: PluginEvent = { name, payload, at: Date.now() };
    this.recent.push(event);
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);

    const slot = this.listeners.get(name);
    if (!slot || slot.size === 0) return;
    for (const [subscriberId, listener] of slot) {
      try {
        await listener(event);
      } catch (e) {
        this.logger.warn(`订阅者 ${subscriberId} 处理事件 ${name} 失败（已忽略）: ${String(e)}`);
      }
    }
  }

  /** 可观测性：最近事件（新的在前） */
  recentEvents(limit = 20): PluginEvent[] {
    return this.recent.slice(-Math.min(Math.max(limit, 1), RECENT_LIMIT)).reverse();
  }

  /** 可观测性：事件 → 订阅者 */
  snapshot(): Array<{ event: PluginEventName; subscribers: string[] }> {
    return Array.from(this.listeners.entries()).map(([event, slot]) => ({
      event,
      subscribers: Array.from(slot.keys()),
    }));
  }
}
