<script setup lang="ts">
import type { NavItem } from './nav'

defineProps<{ items: NavItem[]; activeKey: string }>()
defineEmits<{ (e: 'select', key: string): void }>()
</script>

<template>
  <nav class="dock">
    <button
      v-for="item in items"
      :key="item.key"
      type="button"
      class="dock-item"
      :class="{ active: item.key === activeKey }"
      @click="$emit('select', item.key)"
    >
      <component :is="item.icon" :size="20" :stroke-width="item.key === activeKey ? 2.2 : 1.7" />
      <span>{{ item.label }}</span>
    </button>
  </nav>
</template>

<style scoped>
.dock {
  display: none;
}

@media (max-width: 900px) {
  .dock {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 20;
    display: flex;
    align-items: stretch;
    height: calc(var(--dock-h) + env(safe-area-inset-bottom));
    padding-bottom: env(safe-area-inset-bottom);
    border-top: 1px solid var(--line-soft);
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(12px);
  }
  .dock-item {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--fs-2xs);
    cursor: pointer;
  }
  .dock-item.active {
    color: var(--brand);
  }
  .dock-item.active :deep(svg) {
    filter: drop-shadow(0 4px 8px var(--brand-line));
  }
}
</style>