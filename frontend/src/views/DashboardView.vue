<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NCard, NGi, NGrid, NSelect, NSpace, NSpin, NStatistic, NTag, useMessage } from 'naive-ui'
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
function polyline(values: number[], w: number, h: number, maxOverride?: number) {
  if (!values.length) return ''
  const max = Math.max(1, maxOverride ?? Math.max(...values))
  return values
    .map((v, i) => {
      const x = values.length === 1 ? w / 2 : (i / (values.length - 1)) * w
      const y = h - (v / max) * (h - 6) - 3
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

const buckets = computed(() => series.value?.buckets ?? [])
const reqLine = computed(() => polyline(buckets.value.map((b) => b.requests), 720, 140))
const blockedLine = computed(() => polyline(buckets.value.map((b) => b.blocked), 720, 140, Math.max(...buckets.value.map((b) => b.requests), 1)))
const msLine = computed(() => polyline(buckets.value.map((b) => b.avgMs), 720, 120))
const range = computed(() => {
  const b = buckets.value
  if (!b.length) return ''
  return `${formatTime(b[0].minute * 60)} → ${formatTime(b[b.length - 1].minute * 60)}`
})

onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onUnmounted(() => timer && window.clearInterval(timer))
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">概览</h2>
      </div>
      <n-space align="center" :size="8">
        <n-select v-model:value="rangeMinutes" :options="rangeOptions" size="small" style="width: 130px" @update:value="load" />
        <n-tag v-if="range" size="small" :bordered="false">{{ range }}</n-tag>
      </n-space>
    </div>

    <n-spin :show="loading">
      <n-grid :cols="3" :x-gap="12" :y-gap="12" responsive="screen" item-responsive>
        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="CPU 使用率" :value="series ? series.cpuPercent.toFixed(1) + ' %' : '—'" /></n-card></n-gi>
        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="内存占用" :value="series ? formatBytes(series.memBytes) : '—'" /></n-card></n-gi>
        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="数据库忙等（累计）" :value="series ? String(series.dbBusy) : '—'" /></n-card></n-gi>

        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="请求数" :value="ov?.requests ?? 0" /></n-card></n-gi>
        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="拦截数" :value="ov?.blocked ?? 0" /></n-card></n-gi>
        <n-gi span="3 m:1"><n-card :bordered="false" size="small"><n-statistic label="缓存条目" :value="ov?.cacheEntries ?? 0" /></n-card></n-gi>
      </n-grid>

      <n-card :bordered="false" size="small" class="mt-12px" title="请求数 / 拦截数（每分钟）">
        <svg v-if="buckets.length" viewBox="0 0 720 140" class="chart" preserveAspectRatio="none">
          <line x1="0" y1="137" x2="720" y2="137" stroke="rgba(127,127,127,.25)" />
          <polyline :points="reqLine" fill="none" stroke="var(--rp-primary, #18a058)" stroke-width="2" />
          <polyline :points="blockedLine" fill="none" stroke="var(--rp-danger, #d03050)" stroke-width="2" stroke-dasharray="5 4" />
        </svg>
        <div v-else class="empty">暂无数据（还没有流量，或还没到第一个分钟桶）</div>
        <div class="legend">
          <span><i class="dot" style="background:var(--rp-primary,#18a058)" />请求数</span>
          <span><i class="dot" style="background:var(--rp-danger,#d03050)" />拦截数</span>
        </div>
      </n-card>

      <n-card :bordered="false" size="small" class="mt-12px" title="平均响应时间（毫秒，每分钟）">
        <svg v-if="buckets.length" viewBox="0 0 720 120" class="chart" preserveAspectRatio="none">
          <line x1="0" y1="117" x2="720" y2="117" stroke="rgba(127,127,127,.25)" />
          <polyline :points="msLine" fill="none" stroke="var(--rp-primary, #18a058)" stroke-width="2" />
        </svg>
        <div v-else class="empty">暂无数据</div>
        <div class="legend"><span><i class="dot" style="background:var(--rp-primary,#18a058)" />平均响应时间</span></div>
      </n-card>
    </n-spin>
  </div>
</template>

<style scoped>
.chart { width: 100%; height: 140px; display: block; }
.legend { display: flex; gap: 16px; font-size: 12px; opacity: 0.75; margin-top: 6px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 4px; margin-right: 5px; }
.empty { padding: 28px 0; text-align: center; font-size: 13px; opacity: 0.55; }
</style>
