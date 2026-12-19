<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  NButton, NCard, NDataTable, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem,
  NInput, NInputNumber, NModal, NSelect, NSpace, NSpin, NTabPane, NTabs, NTag, useMessage,
} from 'naive-ui'
import { RotateCcw, Search, SlidersHorizontal, X } from '@lucide/vue'
import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api, type TrafficDetail, type TrafficLog, type WsSessionInfo } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { formatBytes, formatTime, statusType } from '../utils/format'

const route = useRoute()
const message = useMessage()
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const rows = ref<TrafficLog[]>([])
const loading = ref(false)
const detail = ref<TrafficLog | null>(null)
const evidence = ref<TrafficDetail | null>(null)
const evidenceError = ref('')
const evidenceLoading = ref(false)

const ws = ref<WsSessionInfo[]>([])
let wsTimer: number | undefined

const filter = reactive({ minutes: 60, status: null as number | null, host: '', ip: '', path: '' })
const drawerWidth = computed(() => (window.innerWidth < 900 ? '100%' : 640))
const showFilter = ref(false)
/** 工具条的快速搜索：只匹配路径，回车/查询即生效 */
const keyword = ref('')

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
const minutesOptions = [
  { label: '最近 15 分钟', value: 15 },
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
]

/** 弹窗内的草稿：只有点「应用」才回写 filter（取消不影响列表） */
const draftConds = ref<{ field: FilterField; value: string }[]>([])
const draftMinutes = ref(60)
const picking = ref<FilterField | null>(null)
const draftValue = ref('')

const usedFields = computed(() => new Set(draftConds.value.map((c) => c.field)))
const activeCount = computed(
  () => [filter.host, filter.ip, filter.path, filter.status].filter((v) => v !== '' && v !== null && v !== undefined).length,
)
const rangeLabel = computed(
  () => minutesOptions.find((o) => o.value === filter.minutes)?.label ?? '最近 1 小时',
)
const chips = computed(() => {
  const out: { field: FilterField; text: string }[] = []
  if (filter.path) out.push({ field: 'path', text: filter.path })
  if (filter.host) out.push({ field: 'host', text: filter.host })
  if (filter.ip) out.push({ field: 'ip', text: filter.ip })
  if (filter.status) out.push({ field: 'status', text: String(filter.status) })
  return out
})

function condsFromFilter() {
  const out: { field: FilterField; value: string }[] = []
  if (filter.path) out.push({ field: 'path', value: filter.path })
  if (filter.host) out.push({ field: 'host', value: filter.host })
  if (filter.ip) out.push({ field: 'ip', value: filter.ip })
  if (filter.status) out.push({ field: 'status', value: String(filter.status) })
  return out
}

function openFilter() {
  draftConds.value = condsFromFilter()
  draftMinutes.value = filter.minutes
  picking.value = null
  draftValue.value = ''
  showFilter.value = true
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

function applyFilter() {
  const valueOf = (field: FilterField) =>
    draftConds.value.find((c) => c.field === field)?.value ?? ''
  const status = Number(valueOf('status'))
  filter.path = valueOf('path')
  filter.host = valueOf('host')
  filter.ip = valueOf('ip')
  filter.status = Number.isFinite(status) && status > 0 ? status : null
  filter.minutes = draftMinutes.value
  keyword.value = filter.path
  showFilter.value = false
  load()
}

function clearChip(field: FilterField) {
  filter[field] = field === 'status' ? (null as never) : ('' as never)
  if (field === 'path') keyword.value = ''
  load()
}

function clearAll() {
  filter.host = filter.ip = filter.path = ''
  filter.status = null
  keyword.value = ''
  load()
}

function searchByKeyword() {
  filter.path = keyword.value.trim()
  load()
}

const banForm = reactive({ method: 'status403', ttlSecs: 3600, reason: '从流量页封禁' })
const banBusy = ref(false)
const replayBusy = ref(false)
const replayResult = ref<{ status: number; durationMs: number; traceId: string } | null>(null)

async function replay() {
  if (!detail.value) return
  replayBusy.value = true
  replayResult.value = null
  try {
    const r = await api.replayTraffic(detail.value.id)
    replayResult.value = r
    message.success(`重放完成：${r.status} · ${r.durationMs} ms`)
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '重放失败')
  } finally {
    replayBusy.value = false
  }
}

async function banCurrentIp() {
  if (!detail.value) return
  banBusy.value = true
  try {
    await api.createBan({ target: detail.value.ip, method: banForm.method, ttlSecs: banForm.ttlSecs, reason: banForm.reason })
    message.success(`已封禁 ${detail.value.ip}`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '封禁失败')
  } finally {
    banBusy.value = false
  }
}

async function load() {
  loading.value = true
  try {
    rows.value = await api.listLogs({
      minutes: filter.minutes,
      limit: 200,
      site_id: localScope.value ?? undefined,
      status: filter.status ?? undefined,
      host: filter.host.trim() || undefined,
      ip: filter.ip.trim() || undefined,
      path: filter.path.trim() || undefined,
    })
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function loadWs() {
  try {
    const all = await api.wsSessions()
    ws.value = localScope.value === null ? all : all.filter((x) => x.siteId === localScope.value)
  } catch {
    // 进行中会话是辅助信息，拉不到不打扰用户
  }
}

async function open(row: TrafficLog) {
  detail.value = row
  evidence.value = null
  evidenceError.value = ''
  evidenceLoading.value = true
  try {
    evidence.value = await api.trafficDetail(row.id)
  } catch (e) {
    // 采样未命中或响应体不可缓冲：明确告诉用户「没采集」，而不是空白
    evidenceError.value = e instanceof Error ? e.message : '没有采集到证据内容'
  } finally {
    evidenceLoading.value = false
  }
}

/** 头是 JSON 字符串：[[name, value], ...] */
function headerRows(raw?: string): Array<{ name: string; value: string }> {
  if (!raw) return []
  try {
    const list = JSON.parse(raw) as Array<[string, string]>
    return list.map(([name, value]) => ({ name, value }))
  } catch {
    return []
  }
}
const reqHeaders = computed(() => headerRows(evidence.value?.reqHeaders))
const respHeaders = computed(() => headerRows(evidence.value?.respHeaders))
const traceRows = computed(() => {
  const raw = evidence.value?.ruleTrace ?? ''
  if (!raw) return []
  try {
    const list = JSON.parse(raw) as Array<{
      ruleId: number
      matched: boolean
      skippedReason: string
      executed: boolean
      durationUs: number
    }>
    return list.map((s) => ({
      ruleId: s.ruleId,
      result: s.matched ? '命中' : '跳过',
      reason: s.skippedReason || '—',
      executed: s.executed ? '是' : '否',
      durationUs: s.durationUs,
    }))
  } catch {
    return []
  }
})

const timings = computed(() => {
  try {
    return JSON.stringify(JSON.parse(evidence.value?.timings ?? '{}'), null, 2)
  } catch {
    return evidence.value?.timings ?? ''
  }
})

const wsColumns: any[] = [
  { title: '开始', key: 'startedAt', width: 100, render: (r: any) => formatTime(r.startedAt).slice(11) },
  { title: 'Host', key: 'host', width: 160, ellipsis: { tooltip: true }, mobile: false },
  { title: '路径', key: 'path', ellipsis: { tooltip: true } },
  { title: '持续时间', key: 'elapsedMs', width: 100, render: (r: any) => `${Math.round(r.elapsedMs / 1000)} s` },
  { title: '上行', key: 'bytesIn', width: 90, render: (r: any) => formatBytes(r.bytesIn) },
  { title: '下行', key: 'bytesOut', width: 90, render: (r: any) => formatBytes(r.bytesOut) },
  { title: '状态', key: 'live', width: 80, render: () => h(NTag, { size: 'small', type: 'success', bordered: false }, () => '进行中') },
]

const columns: any[] = [
  { title: '时间', key: 'ts', width: 158, render: (r: any) => formatTime(r.ts) },
  { title: 'IP', key: 'ip', width: 130, mobile: false },
  { title: '方法', key: 'method', width: 66 },
  { title: 'Host', key: 'host', width: 160, ellipsis: { tooltip: true }, mobile: false },
  { title: '路径', key: 'path', ellipsis: { tooltip: true } },
  {
    title: '状态',
    key: 'status',
    width: 82,
    render: (r: any) => h(NTag, { size: 'small', bordered: false, type: statusType(r.status) }, () => String(r.status)),
  },
  { title: '规则', key: 'ruleId', width: 70, mobile: false, render: (r: any) => (r.ruleId ? `#${r.ruleId}` : '—') },
  {
    title: '缓存',
    key: 'cacheStatus',
    width: 84,
    mobile: false,
    render: (r: any) =>
      r.cacheStatus === 'hit'
        ? h(NTag, { size: 'small', bordered: false, type: 'success' }, () => 'HIT')
        : r.cacheStatus === 'miss'
          ? h(NTag, { size: 'small', bordered: false }, () => 'MISS')
          : h('span', { class: 'muted' }, '—'),
  },
  {
    title: '耗时',
    key: 'durationMs',
    width: 96,
    render: (r: any) =>
      h('span', { class: 'mono', title: `总耗时 ${r.durationMs} ms · 回源 ${r.upstreamMs ?? 0} ms` }, `${r.durationMs} ms`),
  },
  { title: '出站', key: 'bytesOut', width: 86, mobile: false, render: (r: any) => formatBytes(r.bytesOut) },
]

onMounted(() => {
  load()
  watch(scopeId, load)
  loadWs()
  wsTimer = window.setInterval(loadWs, 2000)
})
onUnmounted(() => {
  if (wsTimer) window.clearInterval(wsTimer)
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">流量</h2>
        
      </div>
    </div>

    <n-card v-if="ws.length" :bordered="false" size="small" class="mb-12px">
      <template #header>
        <n-space align="center" :size="8">
          <n-tag type="success" size="small" :bordered="false">进行中 {{ ws.length }}</n-tag>
          <span class="hint">每 2 秒刷新；时长按断开时间结算</span>
        </n-space>
      </template>
      <n-data-table :columns="wsColumns" :data="ws" :bordered="false" size="small" :pagination="false" />
    </n-card>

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
        <n-button size="small" secondary type="primary" @click="openFilter">
          <template #icon><SlidersHorizontal :size="14" /></template>
          筛选{{ activeCount ? ` · ${activeCount}` : '' }}
        </n-button>
        <n-button size="small" type="primary" @click="searchByKeyword">查询</n-button>
        <n-button
          v-if="activeCount || keyword"
          size="small"
          quaternary
          title="清空筛选"
          @click="clearAll"
        >
          <template #icon><RotateCcw :size="14" /></template>
        </n-button>
      </div>

      <div class="fbar-chips">
        <button type="button" class="fchip fchip--range" @click="openFilter">
          <span class="fchip-label">时间</span>
          <span class="fchip-value">{{ rangeLabel }}</span>
        </button>
        <span v-for="chip in chips" :key="chip.field" class="fchip">
          <button type="button" class="fchip-main" @click="openFilter">
            <span class="fchip-label">{{ FIELD_LABELS[chip.field] }}</span>
            <span class="fchip-value">{{ chip.text }}</span>
          </button>
          <button type="button" class="fchip-x" :aria-label="`移除 ${chip.field}`" @click="clearChip(chip.field)">
            <X :size="11" />
          </button>
        </span>
      </div>
    </div>

    <n-modal v-model:show="showFilter" preset="card" title="筛选流量" class="filter-modal">
      <div class="fdlg">
        <div class="fdlg-block">
          <div class="fdlg-head">时间范围</div>
          <div class="fdlg-fields">
            <button
              v-for="option in minutesOptions"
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
          <n-button @click="showFilter = false">取消</n-button>
          <n-button type="primary" @click="applyFilter">应用</n-button>
        </div>
      </template>
    </n-modal>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading" @row-click="open">
      <template #card="{ row }">
        <div class="ticket">
          <div class="ticket-top">
            <span class="code" :class="row.status >= 500 ? 'c-bad' : row.status >= 400 ? 'c-warn' : 'c-ok'">{{ row.status }}</span>
            <span class="dur">{{ row.durationMs }} ms</span>
          </div>
          <div class="ticket-path">{{ row.method }} {{ row.path }}</div>
          <div class="ticket-meta">
            <span>{{ row.ip }}</span>
            <span class="dim">站点 {{ row.siteId ?? '—' }}</span>
          </div>
          <div class="ticket-trace">
            <span v-if="row.cacheStatus === 'hit'" class="chip ok">HIT</span>
            <span v-else-if="row.cacheStatus === 'miss'" class="chip">MISS</span>
            <span v-if="row.compressed" class="chip">{{ row.compressed }}</span>
            <span class="dim">回源 {{ row.upstreamMs ?? 0 }} ms</span>
            <span class="trace mono">{{ row.traceId }}</span>
          </div>
          <div class="ticket-rule">
            {{ row.ruleId ? `命中规则 #${row.ruleId}` : '未命中规则' }}
          </div>
        </div>
      </template>
    </ResponsiveTable>

    <n-drawer :show="!!detail" :width="drawerWidth" placement="right" @update:show="(v: boolean) => !v && (detail = null)">
      <n-drawer-content :title="detail ? `请求详情 #${detail.id}` : '请求详情'" closable>
        <n-tabs v-if="detail" type="line" animated>
          <n-tab-pane name="summary" tab="概要">
            <n-descriptions :column="1" label-placement="left" bordered size="small">
              <n-descriptions-item label="时间">{{ formatTime(detail.ts) }}</n-descriptions-item>
              <n-descriptions-item label="IP">{{ detail.ip }}</n-descriptions-item>
              <n-descriptions-item label="方法 / 状态">{{ detail.method }} · {{ detail.status }}</n-descriptions-item>
              <n-descriptions-item label="Host">{{ detail.host }}</n-descriptions-item>
              <n-descriptions-item label="路径">{{ detail.path }}</n-descriptions-item>
              <n-descriptions-item label="查询串">{{ detail.query || '-' }}</n-descriptions-item>
              <n-descriptions-item label="站点 ID">{{ detail.siteId ?? '-' }}</n-descriptions-item>
              <n-descriptions-item label="命中规则">{{ detail.ruleId ? `#${detail.ruleId}` : '未命中' }}</n-descriptions-item>
              <n-descriptions-item label="类型">{{ detail.ws ? 'WebSocket / Upgrade' : 'HTTP' }}</n-descriptions-item>
              <n-descriptions-item label="请求 / 响应字节">{{ formatBytes(detail.bytesIn) }} / {{ formatBytes(detail.bytesOut) }}</n-descriptions-item>
              <n-descriptions-item label="耗时">{{ detail.durationMs }} ms</n-descriptions-item>
              <n-descriptions-item label="入口地址">{{ detail.proxyAddr || '-' }}</n-descriptions-item>
              <n-descriptions-item label="TLS">{{ detail.tlsVersion || '明文 HTTP' }}</n-descriptions-item>
              <n-descriptions-item label="缓存 / 压缩">
                {{ detail.cacheStatus || 'bypass' }}<span v-if="detail.compressed"> · {{ detail.compressed }}</span>
              </n-descriptions-item>
              <n-descriptions-item label="回源耗时">{{ detail.upstreamMs ?? 0 }} ms</n-descriptions-item>
              <n-descriptions-item label="追踪号"><span class="mono">{{ detail.traceId || '-' }}</span></n-descriptions-item>
              <n-descriptions-item label="是否拦截">{{ detail.blocked ? '是' : '否' }}</n-descriptions-item>
              <n-descriptions-item label="User-Agent">{{ detail.ua || '-' }}</n-descriptions-item>
            </n-descriptions>

            <n-card :bordered="false" size="small" class="mt-12px" title="重放这次请求">
              <div class="row">
                <n-button size="small" :loading="replayBusy" @click="replay">按原请求再发一次</n-button>
                <span v-if="replayResult" class="hint">
                  → {{ replayResult.status }} · {{ replayResult.durationMs }} ms · trace
                  <span class="mono">{{ replayResult.traceId }}</span>
                </span>
                <span v-else class="hint">结果会作为一条新流量记录（带来源 id）</span>
              </div>
            </n-card>

            <n-card :bordered="false" size="small" class="mt-12px" title="封禁这个 IP">
              <n-space align="center" :wrap="true">
                <n-select v-model:value="banForm.method" class="w-170px" :options="[{ label: 'status403（返回 403）', value: 'status403' }, { label: 'drop（直接断开）', value: 'drop' }]" />
                <n-input-number v-model:value="banForm.ttlSecs" :min="0" class="w-130px" placeholder="秒，0=永久" />
                <n-input v-model:value="banForm.reason" class="w-180px" placeholder="原因" />
                <n-button type="error" :loading="banBusy" @click="banCurrentIp">封禁 {{ detail.ip }}</n-button>
              </n-space>
            </n-card>
          </n-tab-pane>

          <n-tab-pane name="req" tab="请求">
            <div class="section-label">请求头</div>
            <n-data-table
              size="small"
              :bordered="false"
              :pagination="false"
              :columns="[{ title: '头', key: 'name', width: 190 }, { title: '值', key: 'value', ellipsis: { tooltip: true } }]"
              :data="reqHeaders"
            />
            <div class="section-label mt-10px">请求体</div>
            <div class="hint">请求体暂未采集（GET 无体；POST 体在下一版按 tap 采集）</div>
          </n-tab-pane>

          <n-tab-pane name="resp" tab="响应">
            <div class="section-label">响应头</div>
            <n-data-table
              size="small"
              :bordered="false"
              :pagination="false"
              :columns="[{ title: '头', key: 'name', width: 190 }, { title: '值', key: 'value', ellipsis: { tooltip: true } }]"
              :data="respHeaders"
            />
            <div class="section-label mt-10px">响应体</div>
            <n-spin :show="evidenceLoading">
              <div v-if="evidence?.respBody" class="body-box">{{ evidence.respBody }}</div>
              <div v-else class="hint">
                {{ evidenceError || '这条响应没有可展示的响应体（流式/二进制/超过采集上限）' }}
              </div>
            </n-spin>
          </n-tab-pane>

          <n-tab-pane name="trace" tab="匹配链">
            <div class="section-label">按优先级逐条评估；skipped 原因只会是 site / method / path</div>
            <n-data-table
              v-if="traceRows.length"
              size="small"
              :bordered="false"
              :pagination="false"
              :columns="[
                { title: '规则', key: 'ruleId', width: 80, render: (r: any) => `#${r.ruleId}` },
                { title: '结果', key: 'result', width: 80 },
                { title: '跳过原因', key: 'reason', width: 110 },
                { title: '已执行', key: 'executed', width: 80 },
                { title: '耗时', key: 'durationUs', render: (r: any) => `${r.durationUs} µs` },
              ]"
              :data="traceRows"
            />
            <div v-else class="hint">这条请求没有评估任何规则（还没有规则，或规则被停用）。</div>
          </n-tab-pane>

          <n-tab-pane name="timing" tab="耗时">
            <pre class="body-box">{{ timings }}</pre>
          </n-tab-pane>
        </n-tabs>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<style scoped>
.ticket { display: flex; flex-direction: column; gap: 4px; }
.ticket-top { display: flex; justify-content: space-between; align-items: baseline; }
.ticket-top .code { font-size: var(--fs-2xl); font-weight: 700; line-height: 1.1; }
.ticket-top .dur { font-size: var(--fs-sm); color: var(--muted); }
.c-ok { color: var(--ok); }
.c-warn { color: var(--warn); }
.c-bad { color: var(--bad); }
.ticket-path { font-size: var(--fs-lg); font-weight: 500; word-break: break-all; }
.ticket-meta { display: flex; justify-content: space-between; font-size: var(--fs-sm); color: var(--ink-2); }
.ticket-meta .dim { color: var(--muted); }
.ticket-trace { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--fs-xs); color: var(--muted); flex-wrap: wrap; }
.chip { padding: 1px var(--sp-1); border: 1px solid var(--line); border-radius: var(--r-ctl-sm); font-size: var(--fs-2xs); letter-spacing: 0.02em; }
.chip.ok { border-color: var(--ok-soft); background: var(--ok-soft); color: var(--ok); }
.trace { margin-left: auto; color: var(--muted); }
.ticket-rule { font-size: var(--fs-sm); color: var(--muted); border-top: 1px dashed var(--line); padding-top: var(--sp-1); }
.fbar { display: flex; flex-direction: column; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.fbar-main { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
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