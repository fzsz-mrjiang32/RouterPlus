import { describe, expect, it } from 'vitest';
import { MODAL_OBSERVER_INIT } from '../../web/src/utils/modal-observer';

/**
 * v2.0.0-a4：AppShell 浮层侦测 observer 的不变量。
 * 旧实现对同一 target 调两次 observe()，后一次覆盖前一次导致 attributes 监听丢失；
 * 且曾监听 subtree:true 引发强制同步布局卡顿。这里钉住配置，防止回退。
 */
describe('浮层侦测 observer 配置', () => {
  it('单次 observe 即覆盖 attributes + childList，不再拆两次互相覆盖', () => {
    expect(MODAL_OBSERVER_INIT.attributes).toBe(true);
    expect(MODAL_OBSERVER_INIT.childList).toBe(true);
    expect(MODAL_OBSERVER_INIT.attributeFilter).toEqual(['class', 'style']);
  });

  it('绝不递归子树（subtree 必须为 false，避免每次 DOM 变动强制同步布局）', () => {
    expect(MODAL_OBSERVER_INIT.subtree).toBe(false);
    expect(Object.keys(MODAL_OBSERVER_INIT)).not.toContain('subtree: true');
  });
});
