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

/** v2.0.0-a3：新手引导完成标记（首次进入自动弹出，完成后不再自动弹） */
export const ONBOARDING_DONE_KEY = 'rp-onboarding-done';

export function readOnboardingDone(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_DONE_KEY) === '1';
  } catch {
    return true; // 隐私模式 localStorage 不可用 → 不弹，避免每次进入都弹
  }
}

export function writeOnboardingDone(done: boolean): void {
  try {
    localStorage.setItem(ONBOARDING_DONE_KEY, done ? '1' : '0');
  } catch {
    /* 忽略 */
  }
}
