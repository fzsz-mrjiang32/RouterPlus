/**
 * v2.0.0-a3：多引擎档位注册表。
 *
 * 架构（Nest 控制面 / 管理后端 与 数据面解耦）：
 *   请求 → 数据面引擎（Rust Lite/Balanced/Full 或 Nest Production 独立进程）→ 管理后端 / 源站
 *
 * 档位定义本文件是唯一真相（纯数据 + 纯函数，便于单测，不依赖 Nest/Prisma）。
 * - rust-lite / rust-balanced / rust-full：同一个 Rust 二进制，按 ENGINE_TIER 能力开关分层；
 * - nest：NestJS 数据面独立进程（RP_ENGINE_MODE=proxy），与管理后端进程剥离。
 */
export type EngineTier = 'rust-lite' | 'rust-balanced' | 'rust-full' | 'nest';

export interface EngineTierDef {
  id: EngineTier;
  /** 设置页展示名 */
  label: string;
  /** 预览版标记（生产请谨慎） */
  preview: boolean;
  /** 能力开关（对应 Rust ENGINE_TIER_* / Nest 数据面） */
  capabilities: {
    forward: boolean;
    ruleActions: boolean;
    siteRouting: boolean;
    waf: boolean;
    rewrite: boolean;
    worker: boolean;
    trafficLog: boolean;
    stats: boolean;
  };
  /** 引擎实现类型 */
  kind: 'rust' | 'nest';
  /** 传给子进程的档位环境变量值 */
  tierEnv: string;
  /** 说明 */
  note: string;
  /**
   * 数据面**已真实实现**的能力（v2.0.0-a7 起维护）。
   *
   * 与 `capabilities` 的区别：`capabilities` 是「该档位应该提供什么」，
   * `implemented` 是「Rust 数据面现在真的能执行什么」。两者不一致时，
   * `EngineService.computeDataPlaneBlockers()` 会让配置相关流量回退稳定内核，
   * 而不是静默不执行。UI 展示能力完整度请以此为准。
   */
  implemented: {
    ruleActions: string[];
    siteRouting: boolean;
    waf: boolean;
    /** 请求头改写（FULL/JSON_PATH/REGEX + remove） */
    rewriteReqHeaders: boolean;
    /** 改写步骤（确定性步骤 setHeader/removeHeader/jsonPath/regex/setVar/delay；script 步仍回退） */
    rewriteSteps: boolean;
    /** 请求体整体替换（命中规则中最后一条生效） */
    rewriteReqBody: boolean;
    /** 响应头改写（保护头按响应方向判定，set-cookie 原样透传） */
    rewriteResHeaders: boolean;
    /** 响应体 jsonPath 改写（缓冲 body → 模板解析 → 点路径覆写 → 重算长度） */
    rewriteResBody: boolean;
    worker: boolean;
    trafficLog: boolean;
  };
}

const BASE_RUST = {
  forward: true,
  ruleActions: true,
  siteRouting: false,
  waf: false,
  rewrite: false,
  worker: false,
  trafficLog: false,
  stats: true,
};

export const ENGINE_TIERS: Readonly<Record<EngineTier, EngineTierDef>> = {
  'rust-lite': {
    id: 'rust-lite',
    label: 'Rust [Preview] Lite',
    preview: true,
    kind: 'rust',
    tierEnv: 'lite',
    capabilities: { ...BASE_RUST },
    note: '基本功能：HTTP 转发 + 规则动作（pass/mock/deny/drop/redirect，v2.0.0-a6 起含 302 跳转）+ 基础统计。',
    implemented: {
      ruleActions: ['pass', 'deny', 'drop', 'mock', 'redirect'],
      siteRouting: false,
      waf: false,
      rewriteReqHeaders: false,
      rewriteSteps: false,
      rewriteReqBody: false,
      rewriteResHeaders: false,
      rewriteResBody: false,
      worker: false,
      trafficLog: false,
    },
  },
  'rust-balanced': {
    id: 'rust-balanced',
    label: 'Rust [Preview] Balanced',
    preview: true,
    kind: 'rust',
    tierEnv: 'balanced',
    capabilities: {
      ...BASE_RUST,
      siteRouting: true,
      waf: true,
      rewrite: true,
      trafficLog: true,
    },
    note: '在 Lite 之上启用站点路由、WAF 访问控制、请求/响应头改写、确定性改写步骤与流量落库。',
    implemented: {
      ruleActions: ['pass', 'deny', 'drop', 'mock', 'redirect'],
      siteRouting: true,
      waf: true,
      rewriteReqHeaders: true,
      rewriteSteps: true,
      rewriteReqBody: true,
      rewriteResHeaders: true,
      rewriteResBody: true,
      worker: false,
      trafficLog: true,
    },
  },
  'rust-full': {
    id: 'rust-full',
    label: 'Rust [Preview] Full',
    preview: true,
    kind: 'rust',
    tierEnv: 'full',
    capabilities: {
      ...BASE_RUST,
      siteRouting: true,
      waf: true,
      rewrite: true,
      worker: true,
      trafficLog: true,
    },
    note: 'Balanced 全部能力；Worker 脚本与脚本步（rewriteSteps.op=script）仍在迁移中，命中这些配置时自动回退 Nest 稳定内核（不会静默失效）。',
    implemented: {
      ruleActions: ['pass', 'deny', 'drop', 'mock', 'redirect'],
      siteRouting: true,
      waf: true,
      rewriteReqHeaders: true,
      rewriteSteps: true,
      rewriteReqBody: true,
      rewriteResHeaders: true,
      rewriteResBody: true,
      worker: false,
      trafficLog: true,
    },
  },
  nest: {
    id: 'nest',
    label: 'Nest [Production]',
    preview: false,
    kind: 'nest',
    tierEnv: 'nest',
    capabilities: {
      forward: true,
      ruleActions: true,
      siteRouting: true,
      waf: true,
      rewrite: true,
      worker: true,
      trafficLog: true,
      stats: true,
    },
    note: '稳定内核，独立数据面进程，与管理后端剥离。具备全部既有功能。',
    implemented: {
      ruleActions: ['pass', 'deny', 'drop', 'mock', 'redirect', 'rewrite', 'passthrough'],
      siteRouting: true,
      waf: true,
      rewriteReqHeaders: true,
      rewriteSteps: true,
      rewriteReqBody: true,
      rewriteResHeaders: true,
      rewriteResBody: true,
      worker: true,
      trafficLog: true,
    },
  },
};

export const ENGINE_TIER_IDS = Object.keys(ENGINE_TIERS) as EngineTier[];

/** 归一化用户输入的档位；非法值回退 nest（稳定优先）。 */
export function normalizeEngineTier(raw: unknown): EngineTier {
  const s = String(raw ?? '').trim().toLowerCase();
  return (ENGINE_TIER_IDS as string[]).includes(s) ? (s as EngineTier) : 'nest';
}

/** 是否预览档位 */
export function isPreviewTier(tier: EngineTier): boolean {
  return ENGINE_TIERS[tier]?.preview === true;
}

/** 档位是否具备某能力 */
export function tierHas(tier: EngineTier, cap: keyof EngineTierDef['capabilities']): boolean {
  return ENGINE_TIERS[tier]?.capabilities[cap] === true;
}

/** 旧开关 → 档位：true 视为 rust-lite（历史 usePreviewEngine 只对应 Rust 预览数据面）。 */
export function legacyToggleToTier(usePreviewEngine: boolean): EngineTier {
  return usePreviewEngine ? 'rust-lite' : 'nest';
}

/** 档位 → 旧开关（兼容仍读 usePreviewEngine 的代码路径）。 */
export function tierToLegacyToggle(tier: EngineTier): boolean {
  return tier !== 'nest';
}
