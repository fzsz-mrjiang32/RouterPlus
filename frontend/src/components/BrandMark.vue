<script setup lang="ts">
import { useId } from 'vue'

/**
 * 品牌标：一个「入口 → 路由 → 上游」的极简图形。
 * 颜色全部来自令牌（--brand / --brand-pressed / --brand-ink），
 * 换主色时标随之变化，不需要改组件。
 */
withDefaults(defineProps<{ size?: number }>(), { size: 32 })

const gid = `rp-mark-${useId()}`
</script>

<template>
  <svg class="brand-mark" :width="size" :height="size" viewBox="0 0 32 32" aria-hidden="true">
    <defs>
      <linearGradient :id="gid" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="var(--brand)" />
        <stop offset="1" stop-color="var(--brand-pressed)" />
      </linearGradient>
    </defs>
    <rect width="32" height="32" rx="9" :fill="`url(#${gid})`" />
    <path
      d="M10 21.2V17a3.5 3.5 0 0 1 3.5-3.5H21"
      fill="none"
      stroke="var(--brand-ink)"
      stroke-width="2"
      stroke-linecap="round"
    />
    <circle cx="10" cy="23.4" r="2.2" fill="var(--brand-ink)" />
    <path
      d="M18.6 10.5 21.8 13.5 18.6 16.5"
      fill="none"
      stroke="var(--brand-ink)"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>

<style scoped>
.brand-mark {
  flex: none;
  filter: drop-shadow(var(--shadow-brand));
}
</style>