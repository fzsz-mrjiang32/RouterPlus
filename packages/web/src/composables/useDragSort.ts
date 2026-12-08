import { onBeforeUnmount, ref, type Ref } from 'vue';

/**
 * 移动端「长按拖拽排序」组合式函数（F10.2）。
 *
 * 与桌面端 HTML5 drag（draggable + dragstart/dragover/drop）并存：
 * - 触屏：touchstart 起计时，按住 pressMs（默认 120ms，v0.10.4 起可配置）后「武装」为拖拽态
 *   （轻微震动反馈），touchmove 用 elementFromPoint 找目标卡片（卡片需带 data-drag-index），
 *   touchend 落点结算并回调 onReorder。
 * - 武装后 touchmove preventDefault，避免拖动时页面跟着滚动。
 *
 * 用法（规则列表 v0.9.0 起移除移动端 ↑↓ 排序按钮，统一长按拖拽）：
 *   const lp = useLongPressDragSort({ enabled: () => touchUI.value, count: () => rules.value.length, onReorder });
 *   <article :data-drag-index="i" @touchstart="lp.onTouchStart($event, i)" ...>
 */
export interface LongPressDragOptions {
  /** 是否启用（一般传 () => touchUI.value；禁用时 touch 事件全部忽略，走桌面拖拽） */
  enabled: () => boolean;
  /** 列表长度（越界保护） */
  count: () => number;
  /** 落点结算回调：from 拖到 to，调用方负责重排并持久化 */
  onReorder: (from: number, to: number) => void | Promise<void>;
  /**
   * 长按判定时长（毫秒）。
   *
   * v0.10.3 从 300ms 下调到 120ms —— 300ms 门限让手机端「按下去没反应」，
   * 用户以为拖不动，于是长按后手指已经开始滑动，反而被当成滚动，
   * 手感像「时好时坏」。120ms 已能区分「点按」与「拖动」。
   *
   * v0.10.4 起门限改为**可调**（设置-外观，40–600ms，存库 `AppConfig.dragPressMs`）：
   * 小屏 / 高刷屏 / 戴手套想要更快，大屏平板怕误触想要更慢，猜一个全局最优值不现实。
   * 这里用 getter 而不是固定数字，设置改完无需刷新页面，下一次长按即按新门限计时。
   * 缺省 120ms（与 v0.10.3 行为一致）。
   */
  pressMs?: () => number;
}

/** 门限兜底值：与后端 DEFAULT_DRAG_PRESS_MS 一致 */
export const DEFAULT_DRAG_PRESS_MS = 120;
/** 与后端 MIN_DRAG_PRESS_MS / MAX_DRAG_PRESS_MS 对齐，前端也夹一遍防脏值 */
export const MIN_DRAG_PRESS_MS = 40;
export const MAX_DRAG_PRESS_MS = 600;

export interface LongPressDragState {
  /** 已武装（长按命中），卡片高亮进入拖拽态 */
  armed: Ref<boolean>;
  /** 当前拖起的卡片下标 */
  dragIndex: Ref<number | null>;
  /** 悬停目标下标 */
  overIndex: Ref<number | null>;
  onTouchStart: (e: TouchEvent, i: number) => void;
  onTouchMove: (e: TouchEvent) => void;
  onTouchEnd: (e: TouchEvent) => void;
  /** 组件卸载 / 手动取消时清理 */
  reset: () => void;
}

export function useLongPressDragSort(options: LongPressDragOptions): LongPressDragState {
  /** 每次起手现取门限：设置页改完立即生效，不必重建组件 */
  function resolvePressMs(): number {
    const raw = Math.round(Number(options.pressMs?.() ?? DEFAULT_DRAG_PRESS_MS));
    if (!Number.isFinite(raw)) return DEFAULT_DRAG_PRESS_MS;
    return Math.min(MAX_DRAG_PRESS_MS, Math.max(MIN_DRAG_PRESS_MS, raw));
  }

  const armed = ref(false);
  const dragIndex = ref<number | null>(null);
  const overIndex = ref<number | null>(null);

  let timer: number | undefined;
  let startIndex = -1;

  function clearTimer(): void {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  }

  /**
   * v0.10.3：落点插入位。
   *
   * 历史问题：只能「整卡替换」——拖到某张卡片上就是和它交换位置，
   * 无法表达「插到这两张之间」。现在按落点在卡片上半/下半判定 before/after。
   */
  function insertAt(x: number, y: number): { index: number; after: boolean } | null {
    const el = document.elementFromPoint(x, y);
    const card = el?.closest('[data-drag-index]') as HTMLElement | null;
    if (!card) return null;
    const raw = card.dataset.dragIndex;
    if (raw == null) return null;
    const i = Number(raw);
    if (!Number.isInteger(i) || i < 0 || i >= options.count()) return null;
    const rect = card.getBoundingClientRect();
    return { index: i, after: y > rect.top + rect.height / 2 };
  }

  /** 落点处的卡片下标（elementFromPoint + data-drag-index） */
  function indexAt(x: number, y: number): number | null {
    const el = document.elementFromPoint(x, y);
    const card = el?.closest('[data-drag-index]');
    if (!card) return null;
    const raw = (card as HTMLElement).dataset.dragIndex;
    if (raw == null) return null;
    const i = Number(raw);
    return Number.isInteger(i) && i >= 0 && i < options.count() ? i : null;
  }

  /** 起手坐标：门限内位移超过阈值说明用户在滚动，取消武装 */
  let startX = 0;
  let startY = 0;

  function onTouchStart(e: TouchEvent, i: number): void {
    if (!options.enabled()) return;
    const touch = e.touches[0];
    if (!touch) return;
    startIndex = i;
    startX = touch.clientX;
    startY = touch.clientY;
    clearTimer();
    timer = window.setTimeout(() => {
      timer = undefined;
      armed.value = true;
      dragIndex.value = i;
      overIndex.value = i;
      // 轻微震动反馈：长按命中（不支持震动的环境静默忽略）
      try {
        navigator.vibrate?.(12);
      } catch {
        /* ignore */
      }
    }, resolvePressMs());
  }

  function onTouchMove(e: TouchEvent): void {
    if (!armed.value) {
      // 未武装时判断是否已开始滚动：位移 > 8px 取消长按计时，让页面正常滚
      const touch = e.touches[0];
      if (touch && timer !== undefined) {
        if (Math.abs(touch.clientX - startX) > 8 || Math.abs(touch.clientY - startY) > 8) clearTimer();
      }
      return;
    }
    // 已进入拖拽态：阻止页面滚动，让手势专注在列表排序上
    e.preventDefault();
    const touch = e.touches[0];
    if (!touch) return;
    const hit = insertAt(touch.clientX, touch.clientY);
    if (hit) overIndex.value = hit.after ? hit.index + 1 : hit.index;
  }

  function onTouchEnd(e: TouchEvent): void {
    clearTimer();
    if (!armed.value) {
      startIndex = -1;
      return;
    }
    const touch = e.changedTouches[0];
    const from = dragIndex.value;
    const hit = touch ? insertAt(touch.clientX, touch.clientY) : null;
    // before → 插到该卡之前；after → 插到该卡之后（等价于目标下标 +1，结算时已排除自身）
    const target = hit ? (hit.after ? hit.index + 1 : hit.index) : null;
    armed.value = false;
    dragIndex.value = null;
    overIndex.value = null;
    startIndex = -1;
    if (from === null || target === null) return;
    // 插入位语义：target 是「插入前的位置」，from < target 时目标实际前移一位
    const to = from < target ? target - 1 : target;
    if (from === to) return;
    void options.onReorder(from, to);
  }

  function reset(): void {
    clearTimer();
    armed.value = false;
    dragIndex.value = null;
    overIndex.value = null;
    startIndex = -1;
  }

  onBeforeUnmount(reset);

  return { armed, dragIndex, overIndex, onTouchStart, onTouchMove, onTouchEnd, reset };
}
