<script setup lang="ts">
import { ChevronRight } from '@lucide/vue'
import type { NavGroup } from './nav'

withDefaults(
  defineProps<{
    groups: NavGroup[]
    activeKey: string
    inSite?: boolean
    isGlobalScope?: boolean
    scopeName?: string
    scopeMeta?: string
    version?: string
    /** 只有 /_console/health 探活成功才为 true；探不到就不显示运行态（§6 #30） */
    healthOk?: boolean
  }>(),
  {
    inSite: false,
    isGlobalScope: false,
    scopeName: '',
    scopeMeta: '',
    version: '',
    healthOk: false,
  },
)

defineEmits<{ (e: 'select', key: string): void; (e: 'back'): void }>()
</script>

<template>
  <aside class="side">
    <div class="brand">
      <img src="/logo-96.png" alt="RouterPlus" width="32" height="32" class="brand-logo" />
      <div class="brand-text">
        <div class="brand-name">RouterPlus</div>
        <div class="brand-ver mono">{{ version ? `v${version.replace(/^neo-/, '')}` : '控制台' }}</div>
      </div>
    </div>

    <button v-if="inSite" class="back" type="button" @click="$emit('back')">
      <ChevronRight class="back-icon" :size="14" />
      返回站点列表
    </button>

    <div v-if="inSite" class="scope">
      <div class="scope-badge" :class="{ global: isGlobalScope }">
        {{ isGlobalScope ? '全局' : '站点' }}
      </div>
      <div class="scope-text">
        <div class="scope-name">{{ scopeName }}</div>
        <div v-if="scopeMeta" class="scope-meta">{{ scopeMeta }}</div>
      </div>
    </div>

    <nav class="nav">
      <template v-for="group in groups" :key="group.label">
        <div class="nav-label">{{ group.label }}</div>
        <button
          v-for="item in group.items"
          :key="item.key"
          type="button"
          class="nav-item"
          :class="{ active: item.key === activeKey }"
          @click="$emit('select', item.key)"
        >
          <component :is="item.icon" :size="17" :stroke-width="item.key === activeKey ? 2.1 : 1.7" />
          <span>{{ item.label }}</span>
        </button>
      </template>
    </nav>

    <div v-if="healthOk" class="side-foot">
      <span class="side-dot" aria-hidden="true" />
      <span>运行中</span>
    </div>
  </aside>
</template>

<style scoped>
.side {
  position: sticky;
  top: 0;
  height: 100vh;
  display: flex;
  flex-direction: column;
  padding: var(--sp-5) var(--sp-3) var(--sp-4);
  background: var(--surface);
  border-right: 1px solid var(--line-soft);
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: 0 var(--sp-2) var(--sp-5);
}

.brand-logo { border-radius: 8px; display: block; }
.brand-name {
  font-size: var(--fs-lg);
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--ink);
  line-height: 1.2;
}

.brand-ver {
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--muted);
}

.back {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  margin: 0 var(--sp-1) var(--sp-3);
  padding: var(--sp-1) var(--sp-2);
  border: 0;
  border-radius: var(--r-ctl-sm);
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
  transition: color var(--dur) var(--ease), background var(--dur) var(--ease);
}

.back:hover { color: var(--ink); background: var(--hover); }
.back-icon { transform: rotate(180deg); }

.scope {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin: 0 var(--sp-1) var(--sp-4);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--field);
}

.scope-badge {
  flex: none;
  padding: 2px var(--sp-2);
  border-radius: var(--r-ctl-sm);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--fs-2xs);
  font-weight: 650;
  letter-spacing: 0.02em;
}

.scope-badge.global { background: var(--warn-soft); color: var(--warn); }
.scope-text { min-width: 0; }
.scope-name {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.scope-meta {
  font-size: var(--fs-2xs);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.nav { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; }

.nav-label {
  padding: var(--sp-3) var(--sp-3) var(--sp-1);
  font-size: var(--fs-2xs);
  font-weight: 650;
  letter-spacing: 0.08em;
  color: var(--muted);
}

.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  height: 38px;
  padding: 0 var(--sp-3);
  border: 0;
  border-radius: var(--r-ctl);
  background: transparent;
  color: var(--ink-2);
  font: inherit;
  font-size: var(--fs-md);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background var(--dur) var(--ease), color var(--dur) var(--ease);
}

.nav-item:hover { background: var(--hover); color: var(--ink); }
.nav-item.active { background: var(--brand-soft); color: var(--brand); font-weight: 600; }
.nav-item.active::before {
  content: '';
  position: absolute;
  left: calc(var(--sp-2) * -1);
  top: 50%;
  width: 3px;
  height: 18px;
  border-radius: var(--r-pill);
  background: var(--brand);
  transform: translateY(-50%);
}

.side-foot {
  margin-top: auto;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-3) 0;
  border-top: 1px solid var(--line-soft);
  color: var(--muted);
  font-size: var(--fs-2xs);
}

.side-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--ok);
  box-shadow: 0 0 0 3px var(--ok-soft);
}
</style>
