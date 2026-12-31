<script setup lang="ts">
import { NDrawer, NDrawerContent } from 'naive-ui'
import { useUiStore } from '../stores/ui'
import type { NavGroup, NavItem } from './nav'

const props = defineProps<{
  items: NavItem[]
  groups: NavGroup[]
  extras: NavItem[]
  activeKey: string
}>()
const emit = defineEmits<{ (e: 'select', key: string): void }>()
const ui = useUiStore()

function pick(key: string) {
  if (key === 'more') {
    ui.toggleDrawer()
    return
  }
  ui.closeDrawer()
  emit('select', key)
}
</script>

<template>
  <nav class="dock">
    <button
      v-for="item in items"
      :key="item.key"
      type="button"
      class="dock-item"
      :class="{ active: item.key === activeKey }"
      @click="pick(item.key)"
    >
      <component :is="item.icon" :size="20" :stroke-width="item.key === activeKey ? 2.2 : 1.7" />
      <span>{{ item.label }}</span>
    </button>

    <n-drawer
      :show="ui.drawerOpen"
      placement="bottom"
      :height="'auto'"
      @update:show="(v: boolean) => (ui.drawerOpen = v)"
    >
      <n-drawer-content title="全部入口" closable>
        <div class="drawer-groups">
          <template v-for="group in groups" :key="group.label">
            <div class="drawer-label">{{ group.label }}</div>
            <button
              v-for="item in group.items"
              :key="item.key"
              type="button"
              class="drawer-item"
              :class="{ active: item.key === activeKey }"
              @click="pick(item.key)"
            >
              <component :is="item.icon" :size="17" />
              <span>{{ item.label }}</span>
            </button>
          </template>
          <div class="drawer-label">账号</div>
          <button
            v-for="item in extras"
            :key="item.key"
            type="button"
            class="drawer-item"
            @click="pick(item.key)"
          >
            <component :is="item.icon" :size="17" />
            <span>{{ item.label }}</span>
          </button>
        </div>
      </n-drawer-content>
    </n-drawer>
  </nav>
</template>

<style scoped>
.dock {
  display: none;
}

.drawer-groups {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  padding-bottom: var(--sp-2);
}
.drawer-label {
  padding: var(--sp-2) var(--sp-2) var(--sp-1);
  font-size: var(--fs-2xs);
  font-weight: 650;
  letter-spacing: 0.06em;
  color: var(--muted);
}
.drawer-item {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  min-height: 40px;
  padding: 0 var(--sp-3);
  border: 0;
  border-radius: var(--r-ctl);
  background: transparent;
  color: var(--ink-2);
  font: inherit;
  font-size: var(--fs-md);
  text-align: left;
  cursor: pointer;
}
.drawer-item.active { background: var(--brand-soft); color: var(--brand); font-weight: 600; }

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
  .dock-item.active { color: var(--brand); }
  .dock-item.active :deep(svg) {
    filter: drop-shadow(0 4px 8px var(--brand-line));
  }
}
</style>
