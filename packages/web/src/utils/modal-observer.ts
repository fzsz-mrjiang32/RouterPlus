/**
 * 浮层状态侦测的 MutationObserver 配置（v2.0.0-a4 性能修复）。
 *
 * 背景：AppShell 需要感知 Element Plus 浮层（dialog/drawer/message-box）的开合，
 * 以便在浮层打开时收起底部导航栏、并在关闭后清理幽灵滚动锁。
 *
 * 关键约束（踩过的坑）：
 * - 旧实现 `observer.observe(body, {attributes...}); observer.observe(body, {childList:true})`
 *   对**同一 target 调用两次 observe**——DOM 规范里后一次会**覆盖**前一次的 options，
 *   导致 attributes 监听实际丢失（body class 变化不再触发）。必须合并为一次调用。
 * - 绝不监听 `subtree: true`：那会让流量页每秒刷新、表格行 hover、图表重绘等每一次
 *   DOM 变动都进回调，而回调里含 querySelectorAll + getComputedStyle（强制同步布局），
 *   直接表现为拖动卡顿。这里只观察 body 自身的 class/style + 直接子节点变化。
 * - 回调必须经 rAF 合并（见 AppShell 的 scheduleSyncModal），一帧最多判定一次。
 *
 * 抽成纯数据便于单测钉住这些不变量，防止后续有人"顺手"加回 subtree 或拆成两次 observe。
 */

export interface ModalObserverInit {
  attributes: boolean;
  attributeFilter: string[];
  childList: boolean;
  /** 恒为 false/undefined：绝不递归子树 */
  subtree?: false;
}

/** 浮层侦测的唯一 observer 配置真相。 */
export const MODAL_OBSERVER_INIT: ModalObserverInit = {
  attributes: true,
  attributeFilter: ['class', 'style'],
  childList: true,
  subtree: false,
};
