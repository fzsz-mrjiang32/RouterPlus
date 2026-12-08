import { onMounted, onUnmounted, ref, type Ref } from 'vue';

/**
 * 响应式断点：用 matchMedia 监听，避免 resize 事件在滚动时反复触发。
 */
export function useMediaQuery(query: string): Ref<boolean> {
  // 首帧就给出真实值：工具栏/编辑器若等到 onMounted 才切换，会先加载桌面组件再闪回
  const matches = ref(typeof window !== 'undefined' ? window.matchMedia(query).matches : false);
  let mql: MediaQueryList | null = null;

  const update = (e: MediaQueryList | MediaQueryListEvent): void => {
    matches.value = e.matches;
  };

  onMounted(() => {
    mql = window.matchMedia(query);
    matches.value = mql.matches;
    mql.addEventListener('change', update);
  });

  onUnmounted(() => {
    mql?.removeEventListener('change', update);
  });

  return matches;
}

/** 是否移动端布局（< 900px） */
export function useIsMobile(): Ref<boolean> {
  return useMediaQuery('(max-width: 899px)');
}

/** 是否触屏设备（用于规则排序交互的取舍） */
export function useIsCoarsePointer(): Ref<boolean> {
  return useMediaQuery('(pointer: coarse)');
}
