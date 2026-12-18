<script setup lang="ts">
import { computed, useId } from 'vue'
import { Inbox } from '@lucide/vue'
import { formatTime } from '../utils/format'

export interface ChartPoint {
  minute: number
  requests: number
  blocked: number
  avgMs: number
}

const props = withDefaults(
  defineProps<{
    points: ChartPoint[]
    metric?: 'requests' | 'ms'
    title: string
    subtitle?: string
  }>(),
  { metric: 'requests', subtitle: '' },
)

const gid = `chart-fill-${useId()}`
const W = 720
const H = 150

function polyline(values: number[], maxOverride?: number) {
  if (!values.length) return ''
  const max = Math.max(1, maxOverride ?? Math.max(...values))
  return values
    .map((value, index) => {
      const x = values.length === 1 ? W / 2 : (index / (values.length - 1)) * W
      const y = H - (value / max) * (H - 14) - 7
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

function area(values: number[], maxOverride?: number) {
  const line = polyline(values, maxOverride)
  return line ? `0,${H} ${line} ${W},${H}` : ''
}

const isMs = computed(() => props.metric === 'ms')
const peak = computed(() => Math.max(1, ...props.points.map((p) => (isMs.value ? p.avgMs : p.requests))))
const mainLine = computed(() => polyline(props.points.map((p) => (isMs.value ? p.avgMs : p.requests))))
const mainArea = computed(() => area(props.points.map((p) => (isMs.value ? p.avgMs : p.requests))))
const blockedLine = computed(() =>
  isMs.value ? '' : polyline(props.points.map((p) => p.blocked), peak.value),
)
const summary = computed(() =>
  isMs.value ? `毫秒 / 每分钟，峰值 ${Math.round(peak.value)} ms` : `按分钟聚合，峰值 ${peak.value} 次/分钟`,
)

function hhmm(ts: number) {
  return formatTime(ts).slice(11, 16)
}
</script>

<template>
  <section class="panel">
    <header class="panel-head">
      <div>
        <div class="section-title">{{ title }}</div>
        <div class="panel-sub">{{ subtitle || summary }}</div>
      </div>
      <div class="legend">
        <span class="legend-item"><i class="dot brand" />{{ isMs ? '平均响应时间' : '请求数' }}</span>
        <span v-if="!isMs" class="legend-item"><i class="dot bad" />拦截数</span>
      </div>
    </header>

    <template v-if="points.length">
      <svg class="chart" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient :id="gid" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="var(--brand)" stop-opacity="0.24" />
            <stop offset="1" stop-color="var(--brand)" stop-opacity="0" />
          </linearGradient>
        </defs>
        <g stroke="var(--line-soft)" stroke-width="1">
          <line x1="0" :y1="H * 0.25" :x2="W" :y2="H * 0.25" />
          <line x1="0" :y1="H * 0.5" :x2="W" :y2="H * 0.5" />
          <line x1="0" :y1="H * 0.75" :x2="W" :y2="H * 0.75" />
        </g>
        <polygon :points="mainArea" :fill="`url(#${gid})`" />
        <polyline
          :points="mainLine"
          fill="none"
          stroke="var(--brand)"
          stroke-width="2"
          vector-effect="non-scaling-stroke"
          stroke-linejoin="round"
        />
        <polyline
          v-if="blockedLine"
          :points="blockedLine"
          fill="none"
          stroke="var(--bad)"
          stroke-width="1.6"
          stroke-dasharray="4 4"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="axis mono">
        <span>{{ hhmm(points[0].minute * 60) }}</span>
        <span>{{ hhmm(points[points.length - 1].minute * 60) }}</span>
      </div>
    </template>
    <div v-else class="empty">
      <Inbox :size="20" :stroke-width="1.6" />
      <div>暂无数据：还没有流量，或还没到第一个分钟桶</div>
    </div>
  </section>
</template>

<style scoped>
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
  .panel {
    padding: var(--sp-3);
  }
}
</style>
