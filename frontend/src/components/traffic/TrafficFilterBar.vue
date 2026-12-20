<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NInput, NModal } from 'naive-ui'
import { RotateCcw, Search, SlidersHorizontal, X } from '@lucide/vue'

/**
 * 流量筛选条（交互对齐合并前的 main）：
 * - 工具条：路径搜索 + 筛选 + 查询 + 清空；第二行时间与已生效条件胶囊；
 * - 弹窗：时间范围点选 → 条件胶囊可编辑/删除 → 从字段网格选字段再填值；
 * - 只有「应用」才回写，取消不影响当前筛选。
 */
export interface TrafficFilters {
  minutes: number
  host: string
  ip: string
  path: string
  status: number | null
}

const props = defineProps<{ filters: TrafficFilters }>()
const emit = defineEmits<{ (e: 'apply', next: TrafficFilters): void }>()

type FilterField = 'path' | 'host' | 'ip' | 'status'
const FIELD_LABELS: Record<FilterField, string> = {
  path: '路径',
  host: 'Host',
  ip: '客户端 IP',
  status: '状态码',
}
const FIELD_PLACEHOLDER: Record<FilterField, string> = {
  path: '/api',
  host: 'demo.local',
  ip: '203.0.113.',
  status: '404',
}
const ALL_FIELDS: FilterField[] = ['path', 'host', 'ip', 'status']
const RANGE_OPTIONS = [
  { label: '最近 15 分钟', value: 15 },
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
]

const keyword = ref(props.filters.path)
const dialogOpen = ref(false)
const draftConds = ref<{ field: FilterField; value: string }[]>([])
const draftMinutes = ref(props.filters.minutes)
const picking = ref<FilterField | null>(null)
const draftValue = ref('')

const usedFields = computed(() => new Set(draftConds.value.map((c) => c.field)))
const activeCount = computed(
  () => [props.filters.host, props.filters.ip, props.filters.path, props.filters.status].filter((v) => v !== '' && v !== null).length,
)
const rangeLabel = computed(
  () => RANGE_OPTIONS.find((o) => o.value === props.filters.minutes)?.label ?? '最近 1 小时',
)
const chips = computed(() => {
  const out: { field: FilterField; text: string }[] = []
  if (props.filters.path) out.push({ field: 'path', text: props.filters.path })
  if (props.filters.host) out.push({ field: 'host', text: props.filters.host })
  if (props.filters.ip) out.push({ field: 'ip', text: props.filters.ip })
  if (props.filters.status) out.push({ field: 'status', text: String(props.filters.status) })
  return out
})

function condsFromFilters(): { field: FilterField; value: string }[] {
  const out: { field: FilterField; value: string }[] = []
  if (props.filters.path) out.push({ field: 'path', value: props.filters.path })
  if (props.filters.host) out.push({ field: 'host', value: props.filters.host })
  if (props.filters.ip) out.push({ field: 'ip', value: props.filters.ip })
  if (props.filters.status) out.push({ field: 'status', value: String(props.filters.status) })
  return out
}

function openDialog() {
  draftConds.value = condsFromFilters()
  draftMinutes.value = props.filters.minutes
  picking.value = null
  draftValue.value = ''
  dialogOpen.value = true
}

function chooseField(field: FilterField) {
  if (usedFields.value.has(field)) return
  picking.value = field
  draftValue.value = ''
}

function editCond(cond: { field: FilterField; value: string }) {
  picking.value = cond.field
  draftValue.value = cond.value
  draftConds.value = draftConds.value.filter((c) => c.field !== cond.field)
}

function commitPicking() {
  const field = picking.value
  const value = draftValue.value.trim()
  if (!field || !value) return
  draftConds.value = draftConds.value.filter((c) => c.field !== field)
  draftConds.value.push({ field, value })
  picking.value = null
  draftValue.value = ''
}

function removeDraft(index: number) {
  draftConds.value.splice(index, 1)
}

function clearDraft() {
  draftConds.value = []
  picking.value = null
  draftValue.value = ''
}

function apply() {
  const valueOf = (field: FilterField) => draftConds.value.find((c) => c.field === field)?.value ?? ''
  const status = Number(valueOf('status'))
  const next: TrafficFilters = {
    minutes: draftMinutes.value,
    host: valueOf('host'),
    ip: valueOf('ip'),
    path: valueOf('path'),
    status: Number.isFinite(status) && status > 0 ? status : null,
  }
  keyword.value = next.path
  dialogOpen.value = false
  emit('apply', next)
}

function searchByKeyword() {
  emit('apply', { ...props.filters, path: keyword.value.trim() })
}

function clearChip(field: FilterField) {
  emit('apply', {
    ...props.filters,
    [field]: field === 'status' ? null : '',
    ...(field === 'path' ? { path: '' } : {}),
  })
  if (field === 'path') keyword.value = ''
}

function clearAll() {
  keyword.value = ''
  emit('apply', { minutes: props.filters.minutes, host: '', ip: '', path: '', status: null })
}
</script>

<template>
  <div class="fbar">
    <div class="fbar-main">
      <n-input
        v-model:value="keyword"
        size="small"
        clearable
        placeholder="按路径搜索，回车查询"
        class="fbar-search"
        @keyup.enter="searchByKeyword"
      >
        <template #prefix><Search :size="14" /></template>
      </n-input>
      <n-button size="small" secondary type="primary" @click="openDialog">
        <template #icon><SlidersHorizontal :size="14" /></template>
        筛选{{ activeCount ? ` · ${activeCount}` : '' }}
      </n-button>
      <n-button size="small" type="primary" @click="searchByKeyword">查询</n-button>
      <n-button v-if="activeCount || keyword" size="small" quaternary title="清空筛选" @click="clearAll">
        <template #icon><RotateCcw :size="14" /></template>
      </n-button>
    </div>

    <div class="fbar-chips">
      <button type="button" class="fchip fchip--range" @click="openDialog">
        <span class="fchip-label">时间</span>
        <span class="fchip-value">{{ rangeLabel }}</span>
      </button>
      <span v-for="chip in chips" :key="chip.field" class="fchip">
        <button type="button" class="fchip-main" @click="openDialog">
          <span class="fchip-label">{{ FIELD_LABELS[chip.field] }}</span>
          <span class="fchip-value">{{ chip.text }}</span>
        </button>
        <button type="button" class="fchip-x" :aria-label="`移除 ${chip.field}`" @click="clearChip(chip.field)">
          <X :size="11" />
        </button>
      </span>
    </div>

    <n-modal v-model:show="dialogOpen" preset="card" title="筛选流量" class="filter-modal">
      <div class="fdlg">
        <div class="fdlg-block">
          <div class="fdlg-head">时间范围</div>
          <div class="fdlg-fields">
            <button
              v-for="option in RANGE_OPTIONS"
              :key="option.value"
              type="button"
              class="fdlg-field"
              :class="{ on: draftMinutes === option.value }"
              @click="draftMinutes = option.value"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="fdlg-block">
          <div class="fdlg-head">
            <span>已添加条件 {{ draftConds.length }}</span>
            <button v-if="draftConds.length" type="button" class="fdlg-clear" @click="clearDraft">清空</button>
          </div>
          <div v-if="!draftConds.length" class="fdlg-empty">还没有条件：从下面选一个字段</div>
          <div v-else class="fdlg-conds">
            <span v-for="(cond, index) in draftConds" :key="cond.field" class="fchip fchip--draft">
              <button type="button" class="fchip-main" @click="editCond(cond)">
                <span class="fchip-label">{{ FIELD_LABELS[cond.field] }}</span>
                <span class="fchip-value">{{ cond.value }}</span>
              </button>
              <button type="button" class="fchip-x" @click="removeDraft(index)"><X :size="11" /></button>
            </span>
          </div>
        </div>

        <div class="fdlg-block">
          <div class="fdlg-head">添加条件</div>
          <div class="fdlg-fields">
            <button
              v-for="field in ALL_FIELDS"
              :key="field"
              type="button"
              class="fdlg-field"
              :class="{ on: picking === field, used: usedFields.has(field) }"
              :disabled="usedFields.has(field)"
              @click="chooseField(field)"
            >
              {{ FIELD_LABELS[field] }}
            </button>
          </div>
        </div>

        <div v-if="picking" class="fdlg-block">
          <div class="fdlg-head">{{ FIELD_LABELS[picking] }}</div>
          <div class="fdlg-value">
            <n-input
              v-model:value="draftValue"
              :placeholder="FIELD_PLACEHOLDER[picking]"
              @keyup.enter="commitPicking"
            />
            <n-button type="primary" :disabled="!draftValue.trim()" @click="commitPicking">添加</n-button>
          </div>
        </div>
      </div>
      <template #footer>
        <div class="modal-actions">
          <n-button quaternary @click="clearDraft">清空条件</n-button>
          <n-button @click="dialogOpen = false">取消</n-button>
          <n-button type="primary" @click="apply">应用</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.fbar { display: flex; flex-direction: column; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.fbar-main { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
.fbar-main :deep(.n-button) { flex: none; }
.fbar-search { flex: 1 1 180px; min-width: 0; }
.fbar-chips { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
.fchip {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 2px var(--sp-2);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-pill);
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  font-size: var(--fs-sm);
}
.fchip--range { color: var(--muted); }
.fchip-main {
  display: inline-flex;
  align-items: baseline;
  gap: var(--sp-1);
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.fchip-label { color: var(--muted); }
.fchip-value { color: var(--ink); font-weight: 500; }
.fchip-x {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border: 0;
  border-radius: var(--r-pill);
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.fchip-x:hover { background: var(--hover); color: var(--ink); }
.fdlg { display: flex; flex-direction: column; gap: var(--sp-4); }
.fdlg-block { display: flex; flex-direction: column; gap: var(--sp-2); }
.fdlg-head { display: flex; align-items: center; justify-content: space-between; font-size: var(--fs-sm); color: var(--muted); }
.fdlg-fields { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
.fdlg-field {
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-ctl-sm);
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
}
.fdlg-field:hover { border-color: var(--brand-line); color: var(--brand); }
.fdlg-field.on { border-color: var(--brand); background: var(--brand-soft); color: var(--brand); }
.fdlg-field.used { opacity: 0.45; cursor: not-allowed; }
.fdlg-empty { font-size: var(--fs-sm); color: var(--muted); }
.fdlg-conds { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
.fchip--draft { background: var(--brand-soft); border-color: var(--brand-line); color: var(--brand); }
.fdlg-clear {
  border: 0;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fs-sm);
  text-decoration: underline;
  cursor: pointer;
}
.fdlg-value { display: flex; gap: var(--sp-2); }
.fdlg-value > :first-child { flex: 1; }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 640px) {
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
