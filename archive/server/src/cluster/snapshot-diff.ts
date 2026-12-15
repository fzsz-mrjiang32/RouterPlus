/**
 * 集群快照增量同步（v2.0.0-b2 二期）。
 *
 * 一期只做全量快照：配置量小的时候够用，但每次心跳发现版本变化就重传整份
 * 规则/站点/策略，规则上千条时每 30s 一次全量明显浪费。
 *
 * 二期做法：master 缓存「上一版快照」作为基线，slave 带着 since 版本号来拉时
 * 计算 diff，只回传增量的 added / updated / removed；slave 侧用 applySnapshotPatch
 * 把补丁合并回本地基线。
 *
 * 为什么用「内存基线 diff」而不是「按表 updatedAt 过滤」：
 * - updatedAt 过滤拿不到删除（删掉的规则不会出现在查询结果里，slave 会一直留着）；
 * - 补删除就得引入墓碑表或软删除，改动面大且容易和现有 CRUD 打架。
 * - 快照本身是白名单字段 + 内存结构，做一次全量 diff 的成本远低于一次 SQLite 写。
 *
 * 安全边界不变：diff 的对象仍然是 buildSnapshot 产出的白名单快照，敏感字段
 * 在 buildSnapshot 入口就被过滤掉了，增量不会绕过白名单。
 */
import type { ClusterSnapshot, SafeConfig } from './snapshot';

/** 参与增量同步的表（与 ClusterSnapshot 的数组字段一一对应） */
export const SYNC_TABLES = ['rules', 'sites', 'strategies', 'wafRules', 'bannedIps', 'pages', 'workers'] as const;
export type SyncTable = (typeof SYNC_TABLES)[number];

/** 单表增量：新增 / 变更 / 删除（删除只带 id） */
export interface TablePatch {
  added: unknown[];
  updated: unknown[];
  removed: string[];
}

export interface SnapshotPatch {
  baseVersion: number;
  configVersion: number;
  schemaVersion: string;
  /** 仅当安全配置块发生变化时才带整块 */
  config?: SafeConfig;
  tables: Partial<Record<SyncTable, TablePatch>>;
}

/** 取记录主键；无 id 的记录按「不可增量」处理（整表回退全量） */
function idOf(row: unknown): string | null {
  if (!row || typeof row !== 'object') return null;
  const id = (row as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : null;
}

/** 稳定序列化：对象键排序，避免字段顺序不同被误判为变更 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function diffTable(base: unknown[], next: unknown[]): TablePatch | null {
  const baseMap = new Map<string, unknown>();
  for (const row of base) {
    const id = idOf(row);
    // 没有 id 的记录无法做增量定位，交给调用方回退全量
    if (id === null) return null;
    baseMap.set(id, row);
  }
  const added: unknown[] = [];
  const updated: unknown[] = [];
  const seen = new Set<string>();
  for (const row of next) {
    const id = idOf(row);
    if (id === null) return null;
    seen.add(id);
    const prev = baseMap.get(id);
    if (prev === undefined) {
      added.push(row);
    } else if (stableStringify(prev) !== stableStringify(row)) {
      updated.push(row);
    }
  }
  const removed: string[] = [];
  for (const id of baseMap.keys()) {
    if (!seen.has(id)) removed.push(id);
  }
  if (added.length === 0 && updated.length === 0 && removed.length === 0) return null;
  return { added, updated, removed };
}

/**
 * 计算增量补丁。两版快照完全一致时返回 null（调用方回 304 / unchanged）。
 * 任何一张表出现「无 id 记录」时整体返回 null，让调用方回全量快照——
 * 增量宁可不用，也不能因为定位不到记录而漏发。
 */
export function diffSnapshots(base: ClusterSnapshot, next: ClusterSnapshot): SnapshotPatch | null {
  const tables: Partial<Record<SyncTable, TablePatch>> = {};
  for (const table of SYNC_TABLES) {
    const delta = diffTable(base[table] as unknown[], next[table] as unknown[]);
    if (delta === null) {
      // 无法判定「无变化」还是「无法增量」：若两版该表相同则跳过，否则整体回退全量
      if (stableStringify(base[table]) !== stableStringify(next[table])) return null;
      continue;
    }
    tables[table] = delta;
  }
  const configChanged = stableStringify(base.config) !== stableStringify(next.config);
  if (!configChanged && Object.keys(tables).length === 0) return null;
  return {
    baseVersion: base.configVersion,
    configVersion: next.configVersion,
    schemaVersion: next.schemaVersion,
    ...(configChanged ? { config: next.config } : {}),
    tables,
  };
}

/** 把补丁合并回基线快照（不修改入参，返回新对象） */
export function applySnapshotPatch(base: ClusterSnapshot, patch: SnapshotPatch): ClusterSnapshot {
  const out: ClusterSnapshot = {
    ...base,
    configVersion: patch.configVersion,
    schemaVersion: patch.schemaVersion,
    config: patch.config ?? base.config,
    rules: base.rules,
    sites: base.sites,
    strategies: base.strategies,
    wafRules: base.wafRules,
    bannedIps: base.bannedIps,
    pages: base.pages,
    workers: base.workers,
  };
  for (const table of SYNC_TABLES) {
    const delta = patch.tables[table];
    if (!delta) continue;
    const byId = new Map<string, unknown>();
    for (const row of base[table] as unknown[]) {
      const id = idOf(row);
      if (id !== null) byId.set(id, row);
    }
    for (const id of delta.removed) byId.delete(id);
    for (const row of delta.updated) {
      const id = idOf(row);
      if (id !== null) byId.set(id, row);
    }
    for (const row of delta.added) {
      const id = idOf(row);
      if (id !== null) byId.set(id, row);
    }
    (out as unknown as Record<string, unknown>)[table] = Array.from(byId.values());
  }
  return out;
}

/** 补丁是否可直接应用（基线版本必须对得上，schema 必须一致） */
export function canApplyPatch(
  patch: SnapshotPatch,
  currentVersion: number,
  localSchemaVersion: string,
): { ok: boolean; reason?: string } {
  if (patch.schemaVersion !== localSchemaVersion) {
    return { ok: false, reason: `schema 版本不匹配（补丁 ${patch.schemaVersion} / 本地 ${localSchemaVersion}）` };
  }
  if (patch.baseVersion !== currentVersion) {
    return { ok: false, reason: `补丁基线版本不符（补丁 ${patch.baseVersion} / 本地 ${currentVersion}），需回退全量` };
  }
  if (patch.configVersion <= currentVersion) {
    return { ok: false, reason: '补丁版本未推进，忽略' };
  }
  return { ok: true };
}
