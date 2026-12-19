<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  NButton, NCard, NDataTable, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem,
  NInput, NInputNumber, NModal, NSelect, NSpace, NSpin, NTabPane, NTabs, NTag, useMessage,
} from 'naive-ui'

import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api, type TrafficDetail, type TrafficLog, type WsSessionInfo } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import TrafficFilterBar, { type TrafficFilters } from '../components/traffic/TrafficFilterBar.vue'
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

const filter = reactive<TrafficFilters>({ minutes: 60, status: null, host: '', ip: '', path: '' })
const drawerWidth = computed(() => (window.innerWidth < 900 ? '100%' : 640))

function onFilterApply(next: TrafficFilters) {
  Object.assign(filter, next)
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

    <TrafficFilterBar :filters="filter" @apply="onFilterApply" />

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