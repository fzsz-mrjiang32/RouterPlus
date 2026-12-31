<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useLatest } from '../composables/useLatest'
import { useUiStore } from '../stores/ui'
import {
  NButton, NCard, NDataTable, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem,
  NInput, NInputNumber, NModal, NSelect, NSpace, NSpin, NTabPane, NTabs, NTag, useMessage,
} from 'naive-ui'

import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api, type TrafficDetail, type TrafficLog, type WsSessionInfo } from '../api'
import TrafficFilterBar, { type TrafficFilters } from '../components/traffic/TrafficFilterBar.vue'
import RequestList from '../components/traffic/RequestList.vue'
import IpList, { type IpSummary } from '../components/traffic/IpList.vue'
import BanDialog from '../components/traffic/BanDialog.vue'
import { formatBytes, formatTime, statusType } from '../utils/format'

const route = useRoute()
const message = useMessage()
const ui = useUiStore()
const latest = useLatest()

/** 把 mode 与筛选写进 hash query，刷新后条件不丢（PRD P1-3） */
function queryFromHash(): URLSearchParams {
  const hash = window.location.hash
  const q = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : ''
  return new URLSearchParams(q)
}
function persistQuery() {
  const p = new URLSearchParams()
  p.set('mode', mode.value)
  p.set('minutes', String(filter.minutes))
  if (filter.host) p.set('host', filter.host)
  if (filter.ip) p.set('ip', filter.ip)
  if (filter.path) p.set('path', filter.path)
  if (filter.status) p.set('status', String(filter.status))
  const next = `#${route.path}?${p.toString()}`
  if (window.location.hash !== next) window.history.replaceState(null, '', next)
}
const saved = queryFromHash()
const initialMode = saved.get('mode') === 'ips' ? 'ips' : 'requests'
const initialMinutes = Number(saved.get('minutes')) || 60
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const rows = ref<TrafficLog[]>([])
/** 详情里显示名称而不是光秃秃的 ID（#23） */
const ruleNames = ref<Record<number, string>>({})
const siteNames = ref<Record<number, string>>({})
const loading = ref(false)
const detail = ref<TrafficLog | null>(null)
const evidence = ref<TrafficDetail | null>(null)
const evidenceError = ref('')
const evidenceLoading = ref(false)

const ws = ref<WsSessionInfo[]>([])
let wsTimer: number | undefined

const filter = reactive<TrafficFilters>({
  minutes: initialMinutes,
  status: saved.get('status') ? Number(saved.get('status')) : null,
  host: saved.get('host') ?? '',
  ip: saved.get('ip') ?? '',
  path: saved.get('path') ?? '',
})
const viewportWidth = ref(window.innerWidth)
const drawerWidth = computed(() => (viewportWidth.value < 900 ? '100%' : Math.min(640, viewportWidth.value - 48)))
const onResize = () => (viewportWidth.value = window.innerWidth)
type Mode = 'requests' | 'ips'
const mode = ref<Mode>(initialMode)
const ips = ref<IpSummary[]>([])
const ipsLoading = ref(false)
const banShow = ref(false)
const banIp = ref('')

async function loadIps() {
  ipsLoading.value = true
  try {
    ips.value = await api.listTrafficIps({
      minutes: filter.minutes,
      site_id: localScope.value ?? undefined,
      limit: 200,
    })
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    ipsLoading.value = false
  }
}

function switchMode(next: Mode) {
  mode.value = next
  persistQuery()
  if (next === 'ips') loadIps()
}

function openBan(ip: string) {
  banIp.value = ip
  banShow.value = true
}

function afterBan() {
  if (mode.value === 'ips') loadIps()
}

function viewIp(ip: string) {
  filter.ip = ip
  mode.value = 'requests'
  load()
}

function onFilterApply(next: TrafficFilters) {
  Object.assign(filter, next)
  persistQuery()
  load()
}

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


async function loadNames() {
  try {
    const [rules, sites] = await Promise.all([api.listRules(), api.listSites()])
    ruleNames.value = Object.fromEntries(rules.map((r) => [r.id, r.name]))
    siteNames.value = Object.fromEntries(sites.map((s) => [s.id, s.name]))
  } catch {
    // 名称只是锦上添花：拉不到就退回显示 ID
  }
}

async function load() {
  const id = latest.nextId()
  loading.value = true
  try {
    if (mode.value === 'ips') {
      await loadIps()
      return
    }
    const list = await api.listLogs({
      minutes: filter.minutes,
      limit: 200,
      site_id: localScope.value ?? undefined,
      status: filter.status ?? undefined,
      host: filter.host.trim() || undefined,
      ip: filter.ip.trim() || undefined,
      path: filter.path.trim() || undefined,
    })
    if (latest.isLatest(id)) rows.value = list
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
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
/** 证据层里的地理与评分分项（后端写入的 JSON） */
const geoEvidence = computed(() => {
  const raw = (evidence.value as { geo?: string } | null)?.geo
  if (!raw) return null
  try {
    return JSON.parse(raw) as {
      country?: string
      asn?: number
      asnOrg?: string
      unknown?: boolean
      botScore?: number
      botComponents?: Array<{ label: string; score: number }>
    }
  } catch {
    return null
  }
})
const botComponents = computed(() => geoEvidence.value?.botComponents ?? [])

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
    return list.map((s) => {
      const rewrite = (s as { rewrite?: string[] }).rewrite ?? []
      const note = (s as { note?: string }).note ?? ''
      return {
        ruleId: s.ruleId,
        result: s.matched ? '命中' : '跳过',
        reason: s.skippedReason || '—',
        // 改写步骤结果（ADR 0006）：挂一行人话，改写永不静默失败
        note: rewrite.length ? [...rewrite, ...(note ? [note] : [])].join('；') : note,
        executed: s.executed ? '是' : '否',
        durationUs: s.durationUs,
        durationNs: (s as { durationNs?: number }).durationNs ?? s.durationUs * 1000,
      }
    })
  } catch {
    return []
  }
})

/** 缓存状态中文化（PRD §7.5 #15） */
function cacheLabel(status?: string | null): string {
  if (status === 'hit') return '命中缓存'
  if (status === 'miss') return '未命中'
  if (status === 'expired') return '缓存过期'
  return '不走缓存'
}

/** 纳秒 → 人读：亚微秒也能看清（#24） */
function formatDuration(ns: number): string {
  if (!ns) return '<1 ns'
  if (ns < 1000) return `${ns} ns`
  if (ns < 1_000_000) return `${(ns / 1000).toFixed(1)} µs`
  return `${(ns / 1_000_000).toFixed(2)} ms`
}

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

onMounted(() => {
  window.addEventListener('resize', onResize)
  loadNames()
  load()
  loadWs()
  wsTimer = window.setInterval(loadWs, 2000)
})
onUnmounted(() => {
  window.removeEventListener('resize', onResize)
  if (wsTimer) window.clearInterval(wsTimer)
})
watch(scopeId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">流量</h2>
        <div class="page-sub">
          按请求看细节，按 IP 看来源 · 地理数据
          <a href="https://db-ip.com" target="_blank" rel="noopener noreferrer">IP Geolocation by DB-IP</a>
        </div>
      </div>
      <div class="row">
        <div class="seg">
          <button type="button" :class="{ on: mode === 'requests' }" @click="switchMode('requests')">按请求</button>
          <button type="button" :class="{ on: mode === 'ips' }" @click="switchMode('ips')">按 IP</button>
        </div>
        <n-select
          v-if="mode === 'ips'"
          v-model:value="filter.minutes"
          size="small"
          class="w-140px"
          :options="[
            { label: '最近 15 分钟', value: 15 },
            { label: '最近 1 小时', value: 60 },
            { label: '最近 6 小时', value: 360 },
            { label: '最近 24 小时', value: 1440 },
          ]"
          @update:value="loadIps"
        />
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

    <TrafficFilterBar v-if="mode === 'requests'" :filters="filter" @apply="onFilterApply" />

    <RequestList
      v-if="mode === 'requests'"
      :rows="rows"
      :loading="loading"
      @select="open"
    />
    <IpList
      v-else
      :rows="ips"
      :loading="ipsLoading"
      @ban="openBan"
      @view="viewIp"
    />

    <BanDialog v-model:show="banShow" :ip="banIp" @saved="afterBan" />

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
              <n-descriptions-item label="站点">
                <template v-if="detail.siteId">
                  {{ siteNames[detail.siteId] ?? '未知站点' }}
                  <span class="hint">#{{ detail.siteId }}</span>
                </template>
                <template v-else>未归属站点</template>
              </n-descriptions-item>
              <n-descriptions-item label="命中规则">
                <template v-if="detail.ruleId">
                  {{ ruleNames[detail.ruleId] ?? '未知规则' }}
                  <span class="hint">#{{ detail.ruleId }}</span>
                </template>
                <template v-else>未命中</template>
              </n-descriptions-item>
              <n-descriptions-item label="类型">{{ detail.ws ? 'WebSocket 长连接' : 'HTTP' }}</n-descriptions-item>
              <n-descriptions-item label="请求 / 响应字节">{{ formatBytes(detail.bytesIn) }} / {{ formatBytes(detail.bytesOut) }}</n-descriptions-item>
              <n-descriptions-item label="耗时">{{ detail.durationMs }} ms</n-descriptions-item>
              <n-descriptions-item label="入口地址">{{ detail.proxyAddr || '-' }}</n-descriptions-item>
              <n-descriptions-item label="TLS">{{ detail.tlsVersion || '明文 HTTP' }}</n-descriptions-item>
              <n-descriptions-item label="缓存 / 压缩">
                {{ cacheLabel(detail.cacheStatus) }}<span v-if="detail.compressed"> · {{ detail.compressed }}</span>
              </n-descriptions-item>
              <n-descriptions-item label="回源耗时">{{ detail.upstreamMs ?? 0 }} ms</n-descriptions-item>
              <n-descriptions-item label="追踪号"><span class="mono">{{ detail.traceId || '-' }}</span></n-descriptions-item>
              <n-descriptions-item label="是否拦截">{{ detail.blocked ? '是' : '否' }}</n-descriptions-item>
              <n-descriptions-item label="User-Agent">{{ detail.ua || '-' }}</n-descriptions-item>
              <n-descriptions-item label="国家 / ASN">
                {{ detail.country || 'unknown' }}<span v-if="detail.asn"> · AS{{ detail.asn }}</span>
              </n-descriptions-item>
              <n-descriptions-item label="爬虫评分">
                {{ detail.botScore }}
                <span class="hint">（0–100，只作条件与展示，不单独拦截）</span>
                <div v-if="botComponents.length" class="hint">
                  分项：
                  <span v-for="(c, i) in botComponents" :key="i">
                    {{ c.label }} {{ c.score }}<span v-if="i < botComponents.length - 1"> · </span>
                  </span>
                </div>
              </n-descriptions-item>
            </n-descriptions>

            <n-card :bordered="false" size="small" class="mt-12px" title="重放这次请求">
              <div class="row">
                <n-button size="small" :loading="replayBusy" :disabled="!ui.canWrite" title="只读账号不能修改" @click="replay">按原请求再发一次</n-button>
                <span v-if="replayResult" class="hint">
                  → {{ replayResult.status }} · {{ replayResult.durationMs }} ms · trace
                  <span class="mono">{{ replayResult.traceId }}</span>
                </span>
                <span v-else class="hint">结果会作为一条新流量记录（带来源 id）</span>
              </div>
            </n-card>

            <n-button v-if="ui.canWrite" class="mt-12px" type="error" secondary @click="openBan(detail.ip)">
              封禁这个 IP
            </n-button>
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
            <div class="hint">这条请求没有保存请求体。只有开了「证据采集」且响应体在上限内时才会存。</div>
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
            <div class="section-label">按顺序逐条试；没跑的原因：站点不匹配、方法不匹配、路径不匹配、条件不满足</div>
            <n-data-table
              v-if="traceRows.length"
              size="small"
              :bordered="false"
              :pagination="false"
              :columns="[
                {
                  title: '规则',
                  key: 'ruleId',
                  width: 150,
                  render: (r: any) => `${ruleNames[r.ruleId] ?? '规则'} #${r.ruleId}`,
                },
                { title: '结果', key: 'result', width: 70 },
                { title: '跳过原因', key: 'reason', width: 100 },
                { title: '说明', key: 'note', ellipsis: { tooltip: true } },
                { title: '已执行', key: 'executed', width: 70 },
                { title: '耗时', key: 'durationNs', width: 90, render: (r: any) => formatDuration(r.durationNs) },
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
.seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--line-soft);
  border-radius: var(--r-ctl);
  background: var(--field);
}
.seg button {
  padding: var(--sp-1) var(--sp-3);
  border: 0;
  border-radius: var(--r-ctl-sm);
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
}
.seg button.on { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: var(--shadow-1); }
.toolbar { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: var(--sp-3); flex-wrap: wrap; }
.section-label { font-size: var(--fs-sm); color: var(--muted); margin-bottom: var(--sp-1); }
.body-box {
  margin: 0;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-ctl);
  background: var(--field);
  font-family: var(--mono);
  font-size: var(--fs-sm);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 460px;
  overflow: auto;
}
</style>