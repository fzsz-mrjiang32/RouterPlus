<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NSelect, NSpin, useMessage } from 'naive-ui'
import { Cpu, Database, Inbox, Layers, MemoryStick, ShieldX, Waypoints } from '@lucide/vue'
import { api, type Overview } from '../api'
import { formatBytes, formatTime } from '../utils/format'

interface Point { minute: number; requests: number; blocked: number; avgMs: number }
interface Series { minutes: number; buckets: Point[]; cpuPercent: number; memBytes: number; dbBusy: number }

const message = useMessage()
const rangeMinutes = ref(1440)
const rangeOptions = [
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
  { label: '最近 7 天', value: 10080 },
]
const ov = ref<Overview | null>(null)
const series = ref<Series | null>(null)
const loading = ref(true)
let timer: number | undefined

const W = 720
const H = 150

async function load() {
  try {
    const [o, s] = await Promise.all([api.overview(rangeMinutes.value), api.statsSeries(rangeMinutes.value)])
    ov.value = o
    series.value = s
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

/** 折线：把数值映射到 0..1，再映射到 SVG 坐标。 */
function polyline(values: number[], maxOverride?: number) {
  if (!values.length) return ''
  const max = Math.max(1, maxOverride ?? Math.max(...values))
  return values
    .map((v, i) => {
      const x = values.length === 1 ? W / 2 : (i / (values.length - 1)) * W
      const y = H - (v / max) * (H - 14) - 7
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

/** 面积：折线两端落到基线，供渐变填充用。 */
function area(values: number[], maxOverride?: number) {
  const line = polyline(values, maxOverride)
  if (!line) return ''
  return `0,${H} ${line} ${W},${H}`
}

const buckets = computed(() => series.value?.buckets ?? [])
const peakReq = computed(() => Math.max(1, ...buckets.value.map((b) => b.requests)))
const reqLine = computed(() => polyline(buckets.value.map((b) => b.requests)))
const reqArea = computed(() => area(buckets.value.map((b) => b.requests)))
const blockedLine = computed(() => polyline(buckets.value.map((b) => b.blocked), peakReq.value))
const msLine = computed(() => polyline(buckets.value.map((b) => b.avgMs)))
const msArea = computed(() => area(buckets.value.map((b) => b.avgMs)))
const peakMs = computed(() => Math.max(0, ...buckets.value.map((b) => b.avgMs)))
const rangeLabel = computed(() => rangeOptions.find((o) => o.value === rangeMinutes.value)?.label ?? '')
const range = computed(() => {
  const b = buckets.value
  if (!b.length) return ''
  return `${hhmm(b[0].minute * 60)} → ${hhmm(b[b.length - 1].minute * 60)}`
})

function hhmm(ts: number) {
  return formatTime(ts).slice(11, 16)
}

const kpis = computed(() => [
  {
    label: 'CPU 使用率',
    value: series.value ? series.value.cpuPercent.toFixed(1) : '—',
    unit: '%',
    icon: Cpu,
    tone: 'brand',
  },
  {
    label: '内存占用',
    value: series.value ? formatBytes(series.value.memBytes) : '—',
    icon: MemoryStick,
    tone: 'brand',
  },
  {
    label: '数据库忙等',
    value: series.value ? String(series.value.dbBusy) : '—',
    unit: '次',
    icon: Database,
    tone: 'warn',
  },
  { label: '请求数', value: String(ov.value?.requests ?? 0), icon: Waypoints, tone: 'ok' },
  { label: '拦截数', value: String(ov.value?.blocked ?? 0), icon: ShieldX, tone: 'bad' },
  { label: '缓存条目', value: String(ov.value?.cacheEntries ?? 0), icon: Layers, tone: 'muted' },
])

onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onUnmounted(() => timer && window.clearInterval(timer))
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">概览</h2>
        <div class="page-sub">{{ rangeLabel }}的请求、拦截与进程负载，每 5 秒刷新</div>
      </div>
      <div class="row">
        <span v-if="range" class="range mono">{{ range }}</span>
        <n-select v-model:value="rangeMinutes" :options="rangeOptions" size="small" class="range-select" @update:value="load" />
      </div>
    </div>

    <n-spin :show="loading">
      <section class="kpis">
        <article v-for="k in kpis" :key="k.label" class="kpi">
          <span class="kpi-icon" :class="k.tone">
            <component :is="k.icon" :size="16" :stroke-width="1.9" />
          </span>
          <div class="kpi-label">{{ k.label }}</div>
          <div class="kpi-value num">
            {{ k.value }}<span v-if="k.unit && k.value !== '—'" class="kpi-unit">{{ k.unit }}</span>
          </div>
        </article>
      </section>

      <section class="panel">
        <header class="panel-head">
          <div>
            <div class="section-title">请求数 / 拦截数</div>
            <div class="panel-sub">按分钟聚合，纵轴为该区间的峰值 {{ peakReq }}</div>
          </div>
          <div class="legend">
            <span class="legend-item"><i class="dot brand" />请求数</span>
            <span class="legend-item"><i class="dot bad" />拦截数</span>
          </div>
        </header>
        <template v-if="buckets.length">
          <svg class="chart" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id="fill-req" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stop-color="var(--brand)" stop-opacity="0.26" />
                <stop offset="1" stop-color="var(--brand)" stop-opacity="0" />
              </linearGradient>
            </defs>
            <g stroke="var(--line-soft)" stroke-width="1">
              <line x1="0" :y1="H * 0.25" :x2="W" :y2="H * 0.25" />
              <line x1="0" :y1="H * 0.5" :x2="W" :y2="H * 0.5" />
              <line x1="0" :y1="H * 0.75" :x2="W" :y2="H * 0.75" />
            </g>
            <polygon :points="reqArea" fill="url(#fill-req)" />
            <polyline :points="reqLine" fill="none" stroke="var(--brand)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
            <polyline :points="blockedLine" fill="none" stroke="var(--bad)" stroke-width="1.6" stroke-dasharray="4 4" vector-effect="non-scaling-stroke" />
          </svg>
          <div class="axis mono">
            <span>{{ hhmm(buckets[0].minute * 60) }}</span>
            <span>{{ hhmm(buckets[buckets.length - 1].minute * 60) }}</span>
          </div>
        </template>
        <div v-else class="empty">
          <Inbox :size="20" :stroke-width="1.6" />
          <div>暂无数据：还没有流量，或还没到第一个分钟桶</div>
        </div>
      </section>

      <section class="panel">
        <header class="panel-head">
          <div>
            <div class="section-title">平均响应时间</div>
            <div class="panel-sub">毫秒 / 每分钟，峰值 {{ Math.round(peakMs) }} ms</div>
          </div>
          <div class="legend"><span class="legend-item"><i class="dot brand" />平均响应时间</span></div>
        </header>
        <template v-if="buckets.length">
          <svg class="chart" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id="fill-ms" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stop-color="var(--brand)" stop-opacity="0.2" />
                <stop offset="1" stop-color="var(--brand)" stop-opacity="0" />
              </linearGradient>
            </defs>
            <g stroke="var(--line-soft)" stroke-width="1">
              <line x1="0" :y1="H * 0.25" :x2="W" :y2="H * 0.25" />
              <line x1="0" :y1="H * 0.5" :x2="W" :y2="H * 0.5" />
              <line x1="0" :y1="H * 0.75" :x2="W" :y2="H * 0.75" />
            </g>
            <polygon :points="msArea" fill="url(#fill-ms)" />
            <polyline :points="msLine" fill="none" stroke="var(--brand)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
          </svg>
          <div class="axis mono">
            <span>{{ hhmm(buckets[0].minute * 60) }}</span>
            <span>{{ hhmm(buckets[buckets.length - 1].minute * 60) }}</span>
          </div>
        </template>
        <div v-else class="empty">
          <Inbox :size="20" :stroke-width="1.6" />
          <div>暂无数据</div>
        </div>
      </section>
    </n-spin>
  </div>
</template>

<style scoped>
.range-select {
  width: 132px;
}

.range {
  color: var(--muted);
  font-size: var(--fs-xs);
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
  gap: var(--sp-3);
  margin-bottom: var(--sp-3);
}

.kpi {
  position: relative;
  padding: var(--sp-4);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-card);
  background: var(--surface);
  box-shadow: var(--shadow-1);
}

.kpi-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin-bottom: var(--sp-3);
  border-radius: var(--r-ctl-sm);
  background: var(--field);
  color: var(--muted);
}

.kpi-icon.brand { background: var(--brand-soft); color: var(--brand); }
.kpi-icon.ok { background: var(--ok-soft); color: var(--ok); }
.kpi-icon.bad { background: var(--bad-soft); color: var(--bad); }
.kpi-icon.warn { background: var(--warn-soft); color: var(--warn); }

.kpi-label {
  font-size: var(--fs-sm);
  color: var(--muted);
}

.kpi-value {
  margin-top: 2px;
  font-size: var(--fs-2xl);
  font-weight: 650;
  letter-spacing: -0.03em;
  color: var(--ink);
  line-height: 1.2;
}

.kpi-unit {
  margin-left: 3px;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--muted);
  letter-spacing: 0;
}

.panel {
  padding: var(--sp-5);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-card);
  background: var(--surface);
  box-shadow: var(--shadow-2);
}

.panel + .panel {
  margin-top: var(--sp-3);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--sp-3);
  margin-bottom: var(--sp-3);
}

.panel-sub {
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--muted);
}

.legend {
  display: flex;
  gap: var(--sp-4);
  font-size: var(--fs-xs);
  color: var(--muted);
  white-space: nowrap;
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-1);
}

.dot.brand { background: var(--brand); }
.dot.bad { background: var(--bad); }

.chart {
  display: block;
  width: 100%;
  height: 132px;
}

.axis {
  display: flex;
  justify-content: space-between;
  margin-top: var(--sp-2);
  color: var(--muted);
  font-size: var(--fs-2xs);
}

.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--sp-2);
}

@media (max-width: 900px) {
  .kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-2);
  }
  .kpi {
    padding: var(--sp-3);
  }
  .kpi-value {
    font-size: var(--fs-xl);
  }
  .panel {
    padding: var(--sp-3);
  }
  .range {
    display: none;
  }
}
</style>