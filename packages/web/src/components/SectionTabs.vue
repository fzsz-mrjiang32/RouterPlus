<script setup lang="ts">
import { RouterLink, useRoute } from 'vue-router';
import { t } from '../i18n';

/**
 * 业务域内的子页切换。
 * v0.9.0 导航大合并（F10.1）：子页从独立路由改为页内 Tab（?tab= / ?section= 直达），
 * items 的 to 支持 `/path?k=v` 形式；选中判定 = path 相同且 query 全部匹配。
 * 刷新、分享链接、浏览器前进后退都能保持位置。
 */
const props = defineProps<{
  items: Array<{ to: string; key: string }>;
  /** 显式指定选中项（值 = 某个 item.to）。不传时按当前路由自动匹配 */
  active?: string;
}>();

const route = useRoute();

/** 拆出 path 与 query，逐项比对当前路由 */
function isActive(to: string): boolean {
  const qIdx = to.indexOf('?');
  const path = qIdx >= 0 ? to.slice(0, qIdx) : to;
  if (route.path !== path) return false;
  if (qIdx < 0) return true;
  const pairs = new URLSearchParams(to.slice(qIdx + 1));
  for (const [k, v] of pairs) {
    const cur = route.query[k];
    const curText = Array.isArray(cur) ? cur[0] : cur;
    if (curText !== v) return false;
  }
  return true;
}

function isOn(to: string): boolean {
  if (props.active) return to === props.active;
  return isActive(to);
}
</script>

<template>
  <!-- v2.0.0-b2：样式主体改为 UnoCSS 令牌化原子类（原先 33 行 scoped CSS）。
       唯一保留的 scoped 规则是滚动条隐藏——它需要 ::-webkit-scrollbar 伪元素，
       原子类无法表达（任意变体会被 UnoCSS 转成非法选择器）。 -->
  <nav
    class="subnav flex items-center gap-sp-1 p-sp-1 mb-sp-4 border border-solid border-line rounded-ctl bg-surface overflow-x-auto"
    aria-label="section"
  >
    <RouterLink
      v-for="item in items"
      :key="item.to"
      :to="item.to"
      class="flex-none px-sp-4 py-sp-2 rounded-ctl-sm text-md font-600 whitespace-nowrap"
      :class="isOn(item.to) ? 'bg-accent-8 text-accent' : 'text-ink-2 hover:bg-field'"
    >
      {{ t(item.key) }}
    </RouterLink>
  </nav>
</template>

<style scoped>
.subnav {
  scrollbar-width: none;
}
.subnav::-webkit-scrollbar {
  display: none;
}
</style>
