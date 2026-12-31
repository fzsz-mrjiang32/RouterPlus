<script setup lang="ts">
/** 桌面表格 / 手机卡片两套渲染；单元格用渲染函数直接返回 vnode，不重复 defineComponent。 */
import { computed, h, onMounted, onUnmounted, ref } from 'vue'
import { NDataTable } from 'naive-ui'
import EmptyState from './EmptyState.vue'

const props = withDefaults(defineProps<{
  columns: any[]
  data: any[]
  loading?: boolean
  maxHeight?: number
  rowKey?: string
  rowProps?: (row: any) => Record<string, unknown>
  emptyTitle?: string
  emptyDescription?: string
  emptyAction?: { label: string; onClick: () => void }
}>(), {
  loading: false,
  maxHeight: 560,
  emptyTitle: '这里还没有内容',
  emptyDescription: '',
})

const emit = defineEmits<{ (e: 'row-click', row: any): void }>()

const isMobile = ref(false)
const sync = () => (isMobile.value = window.innerWidth < 900)
onMounted(() => { sync(); window.addEventListener('resize', sync) })
onUnmounted(() => window.removeEventListener('resize', sync))

const bodyColumns = computed(() =>
  props.columns.filter((c) => c.key !== 'ops' && c.key !== 'actions' && c.mobile !== false),
)
const opsColumn = computed(() => props.columns.find((c) => c.key === 'ops' || c.key === 'actions'))

function cell(col: any, row: any) {
  const out = col.render ? col.render(row) : row[col.key]
  return out && typeof out === 'object'
    ? out
    : h('span', null, out == null || out === '' ? '—' : String(out))
}

function emptyProps() {
  return {
    title: props.emptyTitle,
    description: props.emptyDescription,
    actions: props.emptyAction ? [props.emptyAction] : [],
  }
}
</script>

<template>
  <n-data-table
    v-if="!isMobile"
    :columns="columns"
    :data="data"
    :loading="loading"
    :bordered="false"
    :max-height="maxHeight"
    :row-props="(row: any) => ({ style: 'cursor:pointer', onClick: () => emit('row-click', row), ...(props.rowProps?.(row) ?? {}) })"
  >
    <template #empty>
      <EmptyState v-bind="emptyProps()" />
    </template>
  </n-data-table>
  <div v-else class="cards">
    <div v-for="(row, i) in data" :key="row[rowKey ?? 'id'] ?? i" class="card" @click="emit('row-click', row)">
      <slot name="card" :row="row">
        <div v-for="col in bodyColumns" :key="col.key" class="line">
          <span class="k">{{ col.title }}</span>
          <span class="v">{{ cell(col, row) }}</span>
        </div>
        <div v-if="opsColumn" class="ops" @click.stop>{{ cell(opsColumn, row) }}</div>
      </slot>
    </div>
    <EmptyState v-if="!data.length" v-bind="emptyProps()" />
  </div>
</template>

<style scoped>
.cards { display: flex; flex-direction: column; gap: var(--sp-2); }
.card {
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--field);
  cursor: pointer;
  transition: border-color var(--dur) var(--ease);
}
.card:hover { border-color: var(--line); }
.line { display: flex; justify-content: space-between; gap: var(--sp-3); font-size: var(--fs-md); padding: 2px 0; }
.k { color: var(--muted); flex: 0 0 auto; }
.v { text-align: right; word-break: break-all; color: var(--ink-2); }
.ops { margin-top: var(--sp-2); display: flex; justify-content: flex-end; }
</style>
