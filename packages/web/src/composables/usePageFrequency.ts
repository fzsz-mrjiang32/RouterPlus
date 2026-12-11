import { computed, ref } from 'vue';

/**
 * RP++ 首页「按浏览频率排序」：记录每个页面入口的点击次数，localStorage 持久化。
 *
 * - 频率表结构：{ [path]: count }
 * - 点击入口时调用 bump(path)，计数 +1；
 * - 主页面列表按 count 降序展示（从未点过的按默认顺序稳定排在后）；
 * - 存储失败（隐私模式）时静默降级为内存态，不影响导航。
 */
const STORAGE_KEY = 'rpplus.pageFrequency';

type Frequency = Record<string, number>;

function loadFrequency(): Frequency {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: Frequency = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function usePageFrequency() {
  const freq = ref<Frequency>(loadFrequency());

  function persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(freq.value));
    } catch {
      /* 隐私模式忽略 */
    }
  }

  function bump(path: string): void {
    freq.value = { ...freq.value, [path]: (freq.value[path] ?? 0) + 1 };
    persist();
  }

  function count(path: string): number {
    return freq.value[path] ?? 0;
  }

  /** 按访问频率降序排列路径；频率相同保持传入顺序（稳定排序） */
  function sortByFrequency<T extends { path: string }>(items: T[]): T[] {
    return items
      .map((item, i) => ({ item, i, c: count(item.path) }))
      .sort((a, b) => b.c - a.c || a.i - b.i)
      .map((x) => x.item);
  }

  const totalVisits = computed(() => Object.values(freq.value).reduce((a, b) => a + b, 0));

  return { freq, bump, count, sortByFrequency, totalVisits };
}
