<script setup lang="ts">
import { h, onMounted, onUnmounted, ref } from 'vue'
import { NCard, NGrid, NGridItem, NStatistic, NDataTable, NTag, useMessage } from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type Overview, type TrafficLog } from '../api'
import { formatBytes, formatTime, statusType } from '../utils/format'

const message = useMessage()
const overview = ref<Overview | null>(null)
const logs = ref<TrafficLog[]>([])
let timer: number | undefined

const columns: DataTableColumns<TrafficLog> = [
  { title: '时间', key: 'ts', width: 160, render: (r) => formatTime(r.ts) },
  { title: '方法', key: 'method', width: 70 },
  { title: 'Host', key: 'host', ellipsis: { tooltip: true } },
  { title: '路径', key: 'path', ellipsis: { tooltip: true } },
  {
    title: '状态',
    key: 'status',
    width: 80,
    render: (r) => h(NTag, { size: 'small', type: statusType(r.status), bordered: false }, () => String(r.status)),
  },
  { title: '耗时', key: 'durationMs', width: 80, render: (r) => `${r.durationMs} ms` },
]


async function load() {
  try {
    overview.value = await api.overview(60)
    logs.value = await api.listLogs({ minutes: 60, limit: 20 })
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onUnmounted(() => window.clearInterval(timer))
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">概览</h2>
        <div class="page-subtitle">最近 60 分钟流量与运行状态，每 5 秒刷新</div>
      </div>
    </div>

    <n-grid :cols="4" :x-gap="12" :y-gap="12" responsive="screen" item-responsive>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="请求数" :value="overview?.requests ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="拦截数" :value="overview?.blocked ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="5xx / 4xx 错误" :value="overview?.errors ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small">
          <n-statistic label="出站流量" :value="formatBytes(overview?.bytesOut ?? 0)" />
        </n-card>
      </n-grid-item>
    </n-grid>

    <n-grid :cols="4" :x-gap="12" :y-gap="12" class="mt-12px" responsive="screen" item-responsive>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="启用站点" :value="overview?.activeSites ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="启用规则" :value="overview?.activeRules ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="生效封禁" :value="overview?.activeBans ?? 0" /></n-card>
      </n-grid-item>
      <n-grid-item span="4 s:2 m:1">
        <n-card :bordered="false" size="small"><n-statistic label="缓存条目" :value="overview?.cacheEntries ?? 0" /></n-card>
      </n-grid-item>
    </n-grid>

    <n-card title="最近流量" :bordered="false" class="mt-16px" size="small">
      <n-data-table :columns="columns" :data="logs" :bordered="false" size="small" :max-height="420" />
    </n-card>
  </div>
</template>
