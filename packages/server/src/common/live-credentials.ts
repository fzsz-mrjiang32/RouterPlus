/**
 * 进程内「活凭证」缓存：R4 重放预填与 R12 踢人共用。
 *
 * 只存在内存，绝不落库；TTL 30 分钟、上限 500 条，按 LRU 淘汰。
 * key 同时支持 trafficId 与 deviceKey（调用方保证命名空间不冲突时可直接使用）。
 */

export interface LiveCredential {
  /** 原始入站请求头（含 authorization / cookie，内存态） */
  headers: Record<string, string>;
  /** token 原文（可选；不落库） */
  token: string | null;
  /** 写入时间戳（毫秒） */
  at: number;
}

export interface LiveCredentialInput {
  headers: Record<string, string>;
  token?: string | null;
}

const TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 500;
const store = new Map<string, LiveCredential>();

/** 清理过期项 */
function prune(now: number): void {
  for (const [key, value] of Array.from(store.entries())) {
    if (now - value.at > TTL_MS) store.delete(key);
  }
}

/** 写入一条活凭证；重复写入刷新时间戳并移到 LRU 末尾 */
export function put(key: string, input: LiveCredentialInput): void {
  if (typeof key !== 'string' || key === '') return;
  const now = Date.now();
  prune(now);
  store.delete(key);
  store.set(key, {
    headers: { ...input.headers },
    token: typeof input.token === 'string' ? input.token : null,
    at: now,
  });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** 读取一条活凭证；过期返回 null 并清理，命中后刷新 LRU 顺序 */
export function get(key: string): LiveCredential | null {
  if (typeof key !== 'string' || key === '') return null;
  const value = store.get(key);
  if (!value) return null;
  if (Date.now() - value.at > TTL_MS) {
    store.delete(key);
    return null;
  }
  store.delete(key);
  store.set(key, value);
  return value;
}

/** 删除一条活凭证（踢人时调用） */
export function remove(key: string): void {
  if (typeof key === 'string') store.delete(key);
}

/** 仅供测试 / 进程退出前清理 */
export function clear(): void {
  store.clear();
}

/** 语义化别名，避免与业务层本地变量名冲突 */
export const putLiveCredentials = put;
export const getLiveCredentials = get;
