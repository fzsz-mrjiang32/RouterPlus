import { ref } from 'vue';
import { gql } from '../api';
import { APP_VERSION } from '../version';

/**
 * v0.10.0 G8：前后端版本单一来源。
 * 后端从 version.json / BUILD_VERSION 读版本，前端不再手写常量。
 * - 模块级 ref 做单例：整个应用只拉一次；
 * - localStorage 缓存：首屏先用缓存值，避免闪烁；后台再校验更新；
 * - 拉取失败回退到 version.ts 的兜底常量。
 */
const CACHE_KEY = 'cloudctl.appVersion';
const display = ref<string>(readCache() || APP_VERSION);
let fetched = false;

function readCache(): string {
  try {
    return localStorage.getItem(CACHE_KEY) || '';
  } catch {
    return '';
  }
}

function writeCache(v: string): void {
  try {
    localStorage.setItem(CACHE_KEY, v);
  } catch {
    /* 忽略 */
  }
}

/** 拉取后端版本（幂等）；返回带 v 前缀的展示版本号 */
async function refresh(): Promise<string> {
  if (fetched) return display.value;
  fetched = true;
  try {
    const data = await gql<{ versionInfo: { current: string } }>(
      `query { versionInfo { current } }`,
    );
    const current = String(data.versionInfo?.current ?? '').trim();
    if (current) {
      display.value = current.startsWith('v') ? current : `v${current}`;
      writeCache(display.value);
    }
  } catch {
    // 离线/未登录时保留兜底值
  }
  return display.value;
}

export function useAppVersion(): { display: typeof display; refresh: typeof refresh } {
  void refresh();
  return { display, refresh };
}
