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
  <nav class="subnav" aria-label="section">
    <RouterLink
      v-for="item in items"
      :key="item.to"
      :to="item.to"
      class="subnav-item"
      :class="{ on: isOn(item.to) }"
    >
      {{ t(item.key) }}
    </RouterLink>
  </nav>
</template>

<style scoped>
.subnav {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  margin-bottom: 16px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  overflow-x: auto;
  scrollbar-width: none;
}
.subnav::-webkit-scrollbar {
  display: none;
}
.subnav-item {
  flex: none;
  padding: 7px 14px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-2);
  white-space: nowrap;
}
.subnav-item:hover {
  background: var(--field);
}
.subnav-item.on {
  background: var(--accent-8);
  color: var(--accent);
}
</style>
