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
/** 手机上默认收起筛选面板（表格已经很窄了） */
const showFilter = ref(false)
const draft = reactive({ host: '', ip: '', path: '', status: null as number | null })
const activeCount = computed(() => [filter.host, filter.ip, filter.path, filter.status].filter((v) => v !== '' && v !== null && v !== undefined).length)
const activeSummary = computed(() => [filter.host && `Host~${filter.host}`, filter.ip && `IP~${filter.ip}`, filter.path && `路径~${filter.path}`, filter.status && `状态 ${filter.status}`].filter(Boolean).join(' · '))
function applyFilter() {
  filter.host = draft.host
  filter.ip = draft.ip
  filter.path = draft.path
  filter.status = draft.status
  showFilter.value = false
  load()
}
function resetFilter() {
  draft.host = draft.ip = draft.path = ''
  draft.status = null
}
function syncDraft() {
  draft.host = filter.host
  draft.ip = filter.ip
  draft.path = filter.path
  draft.status = filter.status
}
const banForm = reactive({ method: 'status403', ttlSecs: 3600, reason: '从流量页封禁' })
const banBusy = ref(false)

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

const minutesOptions = [
  { label: '最近 15 分钟', value: 15 },
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
]

async function load() {
  loading.value = true
  try {
    rows.value = await api.listLogs({
      minutes: filter.minutes,
      limit: 200,
      siteId: localScope.value ?? undefined,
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
  { title: '耗时', key: 'durationMs', width: 76, render: (r: any) => `${r.durationMs} ms` },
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
    <div class="page-header">
      <div>
        <h2 class="page-title">流量</h2>
        
      </div>
    </div>

    <n-card v-if="ws.length" :bordered="false" size="small" class="mb-8px">
      <template #header>
        <n-space align="center" :size="8">
          <n-tag type="success" size="small" :bordered="false">进行中 {{ ws.length }}</n-tag>

        </n-space>
      </template>
      <n-data-table :columns="wsColumns" :data="ws" :bordered="false" size="small" :pagination="false" />
    </n-card>

    <div class="toolbar">
      <n-select v-model:value="filter.minutes" :options="minutesOptions" size="small" style="width: 140px" @update:value="load" />
      <n-button size="small" @click="syncDraft(); showFilter = true">筛选{{ activeCount ? ` · ${activeCount}` : '' }}</n-button>
      <span v-if="activeCount" class="active-hint">{{ activeSummary }}</span>
    </div>

    <n-modal v-model:show="showFilter" preset="card" title="筛选流量" style="max-width: 520px">
      <n-space vertical :size="12">
        <n-input v-model:value="draft.host" placeholder="Host 包含" clearable />
        <n-input v-model:value="draft.ip" placeholder="客户端 IP 包含" clearable />
        <n-input v-model:value="draft.path" placeholder="路径包含" clearable />
        <n-input-number v-model:value="draft.status" placeholder="状态码" :min="100" :max="599" clearable style="width: 100%" />
        <n-space justify="end">
          <n-button quaternary @click="resetFilter">重置</n-button>
          <n-button type="primary" @click="applyFilter">应用</n-button>
        </n-space>
      </n-space>
    </n-modal>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading" @row-click="open">
      <template #card="{ row }">
        <div class="ticket">
          <div class="ticket-top">
            <span class="code" :class="row.status >= 500 ? 'c-bad' : row.status >= 400 ? 'c-warn' : 'c-ok'">{{ row.status }}</span>
            <span class="dur">{{ row.upstreamStatus ?? '—' }}</span>
          </div>
          <div class="ticket-path">{{ row.method }} {{ row.path }}</div>
          <div class="ticket-meta">
            <span>{{ row.ip }}</span>
            <span class="dim">{{ row.host }}</span>
            <span class="dim">{{ row.upstreamAddr || '本机响应' }}</span>
          </div>
          <div class="ticket-rule">
            {{ row.ruleName || (row.ruleId ? `#${row.ruleId}` : '未命中') }} · {{ row.durationMs }} ms{{ row.cacheStatus ? ` · ${row.cacheStatus}` : '' }}{{ row.compressed ? ' · 压缩' : '' }}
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
              <n-descriptions-item label="命中规则">{{ detail.ruleName || (detail.ruleId ? `#${detail.ruleId}` : '未命中') }}</n-descriptions-item>
              <n-descriptions-item label="追踪号">{{ detail.traceId || '—' }}</n-descriptions-item>
              <n-descriptions-item label="入口 / 上游">{{ detail.proxyAddr || '—' }} → {{ detail.upstreamAddr || '本机响应' }}</n-descriptions-item>
              <n-descriptions-item label="缓存 / 压缩">{{ detail.cacheStatus || '—' }} / {{ detail.compressed ? '是' : '否' }}</n-descriptions-item>
              <n-descriptions-item label="回源耗时">{{ detail.upstreamMs == null ? '—' : detail.upstreamMs + ' ms' }}</n-descriptions-item>
              <n-descriptions-item label="类型">{{ detail.ws ? 'WebSocket / Upgrade' : 'HTTP' }}</n-descriptions-item>
              <n-descriptions-item label="请求 / 响应字节">{{ formatBytes(detail.bytesIn) }} / {{ formatBytes(detail.bytesOut) }}</n-descriptions-item>
              <n-descriptions-item label="耗时">{{ detail.durationMs }} ms</n-descriptions-item>
              <n-descriptions-item label="是否拦截">{{ detail.blocked ? '是' : '否' }}</n-descriptions-item>
              <n-descriptions-item label="User-Agent">{{ detail.ua || '-' }}</n-descriptions-item>
            </n-descriptions>

            <n-card :bordered="false" size="small" class="mt-12px" title="封禁这个 IP">
              <n-space align="center" :wrap="true">
                <n-select v-model:value="banForm.method" style="width: 170px" :options="[{ label: 'status403（返回 403）', value: 'status403' }, { label: 'drop（直接断开）', value: 'drop' }]" />
                <n-input-number v-model:value="banForm.ttlSecs" :min="0" style="width: 130px" placeholder="秒，0=永久" />
                <n-input v-model:value="banForm.reason" style="width: 180px" placeholder="原因" />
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
            <div class="op-60 text-13px">请求体暂未采集（GET 无体；POST 体在下一版按 tap 采集）</div>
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
              <div v-else class="op-60 text-13px">
                {{ evidenceError || '这条响应没有可展示的响应体（流式/二进制/超过采集上限）' }}
              </div>
            </n-spin>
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
.ticket-top .code { font-size: 20px; font-weight: 700; line-height: 1.1; }
.ticket-top .dur { font-size: 12px; opacity: 0.6; }
.c-ok { color: var(--rp-primary, #18a058); }
.c-warn { color: #f0a020; }
.c-bad { color: #d03050; }
.ticket-path { font-size: 14px; font-weight: 500; word-break: break-all; }
.ticket-meta { display: flex; justify-content: space-between; font-size: 12px; opacity: 0.75; }
.ticket-meta .dim { opacity: 0.8; }
.ticket-rule { font-size: 12px; opacity: 0.6; border-top: 1px dashed rgba(127,127,127,.25); padding-top: 4px; }
.toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
.active-hint { font-size: 12px; opacity: 0.55; }
.section-label {
  font-size: 12px;
  color: #8a8f98;
  margin-bottom: 6px;
}
.body-box {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(127, 127, 127, 0.08);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 460px;
  overflow: auto;
}
</style>