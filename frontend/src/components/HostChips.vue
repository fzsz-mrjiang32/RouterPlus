<script setup lang="ts">
import { computed } from 'vue'
import { NTooltip } from 'naive-ui'

/** Host 列表：超长省略 + 悬停看全量，通配符单独标出；不撑破容器。 */
const props = withDefaults(
  defineProps<{
    hosts: string[]
    fallback?: boolean
    max?: number
  }>(),
  { fallback: false, max: 3 },
)

const shown = computed(() => props.hosts.slice(0, props.max))
const rest = computed(() => Math.max(0, props.hosts.length - props.max))
const all = computed(() => props.hosts.join(', '))
</script>

<template>
  <div class="host-chips">
    <template v-if="hosts.length">
      <n-tooltip trigger="hover">
        <template #trigger>
          <span class="host-list mono">
            <span v-for="host in shown" :key="host" class="host-chip" :class="{ wildcard: host.startsWith('*.') }">
              {{ host }}
            </span>
            <span v-if="rest" class="host-more">+{{ rest }}</span>
          </span>
        </template>
        {{ all }}
      </n-tooltip>
    </template>
    <span v-else-if="fallback" class="host-fallback">兜底站点</span>
    <span v-else class="host-fallback">内置路径</span>
  </div>
</template>

<style scoped>
.host-chips { min-width: 0; max-width: 100%; }
.host-list { display: inline-flex; align-items: center; gap: var(--sp-1); max-width: 100%; overflow: hidden; }
.host-chip {
  padding: 1px var(--sp-2);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-ctl-sm);
  background: var(--field);
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 180px;
}
.host-chip.wildcard { border-color: var(--brand-line); color: var(--brand); }
.host-more { font-size: var(--fs-xs); color: var(--muted); flex: none; }
.host-fallback { font-size: var(--fs-xs); color: var(--muted); }
</style>
