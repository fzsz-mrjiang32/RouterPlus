<script setup lang="ts">
/** KPI 小块：label / value / unit / tone / icon，Dashboard 与站点页共用。 */
import type { Component } from 'vue'

withDefaults(
  defineProps<{
    label: string
    value: string
    unit?: string
    tone?: 'brand' | 'ok' | 'bad' | 'warn' | 'muted'
    icon?: Component
    hint?: string
  }>(),
  { unit: '', tone: 'brand', hint: '' },
)
</script>

<template>
  <article class="stat-tile">
    <span v-if="icon" class="tile-icon" :class="tone">
      <component :is="icon" :size="16" :stroke-width="1.9" />
    </span>
    <div class="tile-label">{{ label }}</div>
    <div class="tile-value num">
      {{ value }}<span v-if="unit && value !== '—'" class="tile-unit">{{ unit }}</span>
    </div>
    <div v-if="hint" class="tile-hint">{{ hint }}</div>
  </article>
</template>

<style scoped>
.stat-tile {
  padding: var(--sp-4);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-card);
  background: var(--surface);
  box-shadow: var(--shadow-1);
}
.tile-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin-bottom: var(--sp-2);
  border-radius: var(--r-ctl-sm);
  background: var(--field);
  color: var(--muted);
}
.tile-icon.brand { background: var(--brand-soft); color: var(--brand); }
.tile-icon.ok { background: var(--ok-soft); color: var(--ok); }
.tile-icon.bad { background: var(--bad-soft); color: var(--bad); }
.tile-icon.warn { background: var(--warn-soft); color: var(--warn); }
.tile-label { font-size: var(--fs-sm); color: var(--muted); }
.tile-value {
  margin-top: 2px;
  font-size: var(--fs-2xl);
  font-weight: 650;
  letter-spacing: -0.03em;
  color: var(--ink);
  line-height: 1.2;
}
.tile-unit { margin-left: 3px; font-size: var(--fs-sm); font-weight: 500; color: var(--muted); letter-spacing: 0; }
.tile-hint { margin-top: var(--sp-1); font-size: var(--fs-xs); color: var(--muted); }
@media (max-width: 900px) {
  .stat-tile { padding: var(--sp-3); }
  .tile-value { font-size: var(--fs-xl); }
}
</style>
