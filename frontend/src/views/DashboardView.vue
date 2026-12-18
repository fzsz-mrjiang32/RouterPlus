<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NSelect, NSpin, useMessage } from 'naive-ui'
import { Cpu, Database, Layers, MemoryStick, ShieldX, Waypoints } from '@lucide/vue'
import { api, type Overview } from '../api'
import TrafficChart from '../components/TrafficChart.vue'
import { formatBytes } from '../utils/format'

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

const buckets = computed(() => series.value?.buckets ?? [])
const rangeLabel = computed(() => rangeOptions.find((o) => o.value === rangeMinutes.value)?.label ?? '')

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
      <n-select
        v-model:value="rangeMinutes"
        :options="rangeOptions"
        size="small"
        class="range-select"
        @update:value="load"
      />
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

      <TrafficChart :points="buckets" metric="requests" title="请求数 / 拦截数" />
      <TrafficChart :points="buckets" metric="ms" title="平均响应时间" />
    </n-spin>
  </div>
</template>

<style scoped>
.range-select {
  width: 132px;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
  gap: var(--sp-3);
  margin-bottom: var(--sp-3);
}

.kpi {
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
  .range-select {
    width: 128px;
  }
}
</style>
