/**
 * 前端轻量偏好开关（不进主题 store，避免把「数据刷新策略」和「外观」耦合在一起）。
 *
 * 目前只有一项：概览页是否用 SSE 静默刷新。
 * - 默认开启（未写入任何值时按开启处理）
 * - 值只存 '1' / '0'，避免 JSON 解析成为新的失败点
 */
export const SILENT_REFRESH_KEY = 'cc-silent-refresh';

/** 读取「概览静默刷新」开关；localStorage 不可用（隐私模式）时按默认开启 */
export function readSilentRefresh(): boolean {
  try {
    const raw = localStorage.getItem(SILENT_REFRESH_KEY);
    if (raw === null) return true;
    return raw === '1';
  } catch {
    return true;
  }
}

/** 写入「概览静默刷新」开关；写入失败忽略（不阻塞界面） */
export function writeSilentRefresh(on: boolean): void {
  try {
    localStorage.setItem(SILENT_REFRESH_KEY, on ? '1' : '0');
  } catch {
    /* 隐私模式忽略 */
  }
}
