<script setup lang="ts">
/**
 * 品牌图标：直接采用 Lucide 官方开源图标 `waypoints`（lucide-static v0.468.0，ISC License），
 * 不再自绘。仅通过 CSS 变量着色以适配明暗主题，几何形状保持 Lucide 原始路径。
 */
withDefaults(defineProps<{ size?: number; title?: string }>(), { size: 40, title: 'RouterPlus' });
</script>

<template>
  <!-- @license lucide-static v0.468.0 - ISC -->
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    role="img"
    :aria-label="title"
    class="brand-logo"
  >
    <circle cx="12" cy="4.5" r="2.5" />
    <path d="m10.2 6.3-3.9 3.9" />
    <circle cx="4.5" cy="12" r="2.5" />
    <path d="M7 12h10" />
    <circle cx="19.5" cy="12" r="2.5" />
    <path d="m13.8 17.7 3.9-3.9" />
    <circle cx="12" cy="19.5" r="2.5" />
  </svg>
</template>

<style scoped>
.brand-logo {
  color: var(--accent);
  display: block;
  flex: none;
}
</style>
