import { ref } from 'vue';

/**
 * v0.10.4：长按拖拽门限（毫秒）的前端运行态。
 *
 * 真值在服务端 `AppConfig.dragPressMs`（设置-外观 可调 40–600ms）。
 * 这里只做「一份全局可读的镜像」：
 * - 应用启动时 `syncDragPressMs()` 拉一次；
 * - 设置页保存后立即回写，不必刷新页面；
 * - `useLongPressDragSort` 通过 getter 读取，每次起手现取，改完即生效。
 *
 * 放全局而不是各页面各存一份，是因为规则页、规则组页、将来的其他列表
 * 都用同一套手感——用户调一次应该处处生效。
 */

export const DEFAULT_DRAG_PRESS_MS = 120;
export const MIN_DRAG_PRESS_MS = 40;
export const MAX_DRAG_PRESS_MS = 600;

/** 当前生效门限（毫秒） */
export const dragPressMs = ref(DEFAULT_DRAG_PRESS_MS);

/** 夹紧到合法区间：脏值（NaN / 0 / 负数 / 超界）一律回退默认值 */
export function normalizeDragPressMs(raw: unknown): number {
  const value = Math.round(Number(raw));
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_DRAG_PRESS_MS;
  return Math.min(MAX_DRAG_PRESS_MS, Math.max(MIN_DRAG_PRESS_MS, value));
}

/** 写入本地镜像（设置页保存成功后调用；服务端已规范化，这里再夹一次兜底） */
export function setDragPressMs(value: unknown): void {
  dragPressMs.value = normalizeDragPressMs(value);
}
