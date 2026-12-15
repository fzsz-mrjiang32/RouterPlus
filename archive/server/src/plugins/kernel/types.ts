import type { SearchProvider } from './search';

/**
 * v0.11.4 插件内核类型定义。
 *
 * 旧插件系统只有「开关 + 配置表单」，逻辑仍硬编码在各 service 里，
 * 新增一个能力必须同时改 plugin.service、业务 service、前端表单三处。
 *
 * 新内核把三件事拆开：
 * - **hook**：插件在固定切点（请求前 / 响应后 / 登录 / 落库 / 封禁）注册处理函数；
 * - **event**：插件之间通过事件总线解耦通信，不直接互相 import；
 * - **UI binder**：插件声明式描述配置表单，前端统一渲染，不再各写一套。
 */

/** 固定切点：新增切点必须同步文档，避免插件作者猜 */
export type HookPoint =
  | 'request:before'
  | 'response:after'
  | 'identity:login'
  | 'traffic:recorded'
  | 'ban:applied'
  | 'crawler:scored';

export const HOOK_POINTS: readonly HookPoint[] = [
  'request:before',
  'response:after',
  'identity:login',
  'traffic:recorded',
  'ban:applied',
  'crawler:scored',
];

/**
 * 第4条：模块能力（capability）。
 *
 * 过去「某个功能属于哪个模块」靠前端硬编码（关掉 identity.boeyu 就隐藏策略/会话），
 * 这是把「模块」当页面开关的奇怪逻辑。现在反过来：**功能由模块自身声明提供**，
 * 主干/前端只问内核「当前装了哪些能力」，不再认识具体插件 id。
 *
 * 新增能力只改模块自己的 `capabilities` 声明，主干零改动。
 */
export type ModuleCapability =
  | 'identity.boeyu'
  | 'strategy.editor'
  | 'sessions'
  | 'device-id-hints';

/** 全部能力枚举（内核快照与前端展示用） */
export const MODULE_CAPABILITIES: readonly ModuleCapability[] = [
  'identity.boeyu',
  'strategy.editor',
  'sessions',
  'device-id-hints',
];

/** 插件事件名：约定 `域:动作`，内核不校验具体值 */
export type PluginEventName = string;

export interface HookContext {
  /** 触发该 hook 的插件 id（内置模块或外部协议插件） */
  pluginId: string;
  /** 切点对应的业务载荷（结构由切点约定，插件自行防御式读取） */
  payload: Record<string, unknown>;
  /** 触发时间 */
  at: number;
}

export type HookHandler = (ctx: HookContext, api: PluginHookApi) => void | Promise<void>;

/**
 * 交给插件 handler 的内核能力（只暴露安全子集，插件拿不到内核实例）。
 *
 * - `emit`：向事件总线广播，插件之间解耦通信；
 * - `bump`：打点计数（`hook` / `事件` / 自定义 key），出现在内核快照里，
 *   让「插件到底跑没跑」在控制台可观测，而不是只能翻日志。
 */
export interface PluginHookApi {
  emit(name: PluginEventName, payload?: Record<string, unknown>): Promise<void>;
  bump(key: string, delta?: number): void;
}

/** UI binder 字段类型（与前端 PluginsView 的 FieldDef 对齐） */
export interface UiField {
  key: string;
  label: string;
  type: 'boolean' | 'number' | 'string' | 'select';
  hint?: string;
  min?: number;
  max?: number;
  options?: Array<{ value: string | number; label: string }>;
  default?: unknown;
}

/** 内置插件模块：除 boeyu 协议外全部内嵌 */
export interface BuiltinPluginModule {
  id: string;
  name: string;
  /**
   * 是否为外部协议插件（不内嵌实现）。
   * 目前只有 identity.boeyu：它绑定特定客户端报文结构，随客户端演进单独维护。
   */
  external?: boolean;
  version: string;
  description: string;
  /** 能力标签：identity / dns / certificate / proxy（展示用） */
  capabilities: string[];
  /**
   * 第4条：本模块**提供**的功能（能力声明）。
   * 与 capabilities 的区别：capabilities 是分类标签，provides 是可通过内核查询的
   * 实际能力 key；删除模块后这些能力从内核消失，主干据此降级，不留功能残壳。
   */
  provides?: readonly ModuleCapability[];
  defaultEnabled: boolean;
  defaultConfig: Record<string, unknown>;
  /** UI binder：声明式表单 */
  ui: UiField[];
  /** 可选：注册 hook */
  hooks?: Partial<Record<HookPoint, HookHandler>>;
  /** 可选：该插件关心的事件（仅用于可观测性展示） */
  listens?: PluginEventName[];
  /**
   * 可选：向控制台全局搜索提供结果（v1.0.1）。
   *
   * 插件掌握的资源（爬虫标记路径、DNS 记录、策略模板……）内核不知道，
   * 声明一个 search 就能让自己的资源出现在 ⌘K 搜索里，无需改内核代码。
   * 只有**已启用**的插件会被调用；抛错只丢该插件的结果。
   */
  search?: SearchProvider;
}
