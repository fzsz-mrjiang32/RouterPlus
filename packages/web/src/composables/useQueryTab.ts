import { computed, ref, watch, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

/**
 * 页内 Tab 与 URL query 的双向同步（F10.1/F10.11）。
 *
 * v0.9.0 导航大合并后，原独立子页（规则组 / IP 身份 / DNS / 端口 / 插件 / 日志 / 关于 /
 * 统计）全部下沉为页内 Tab 或设置 section。Tab 状态写在 query（?tab= / ?section=），
 * 刷新、分享、前进后退都能保持位置；直达旧路径时由 router redirect 带上对应 query。
 *
 * 用法：
 *   const tab = useQueryTab('tab', ['rules', 'groups', 'waf'], 'rules');
 *   // tab.value 读写自动同步 route.query.tab
 */
export function useQueryTab(
  name: string,
  valid: readonly string[],
  fallback: string,
): Ref<string> {
  const route = useRoute();
  const router = useRouter();

  /** query 缺失 / 非法时回退默认 Tab（不写回 URL，保持分享链接的原始形态） */
  function normalize(): string {
    const q = route.query[name];
    const v = typeof q === 'string' && valid.includes(q) ? q : '';
    return v || fallback;
  }

  const current = ref<string>(normalize());

  // 浏览器前进 / 后退：query 变化即时同步
  watch(
    () => route.query[name],
    () => {
      current.value = normalize();
    },
  );

  function set(next: string): void {
    const value = valid.includes(next) ? next : fallback;
    current.value = value;
    if (route.query[name] === value) return;
    void router.push({ query: { ...route.query, [name]: value } });
  }

  return computed<string>({
    get: () => current.value,
    set: (next) => set(next),
  });
}
