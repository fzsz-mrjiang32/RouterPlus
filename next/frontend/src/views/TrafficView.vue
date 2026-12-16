<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NCard, NDataTable, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem,
  NInput, NInputNumber, NSelect, NSpace, NTag, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type TrafficLog } from '../api'
import { formatBytes, formatTime, statusType } from '../utils/format'

const message = useMessage()
const rows = ref<TrafficLog[]>([])
const loading = ref(false)
const detail = ref<TrafficLog | null>(null)

const filter = reactive({ minutes: 60, status: null as number | null, host: '', ip: '', path: '' })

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

const columns: DataTableColumns<TrafficLog> = [
  { title: '时间', key: 'ts', width: 158, render: (r) => formatTime(r.ts) },
  { title: 'IP', key: 'ip', width: 130 },
  { title: '方法', key: 'method', width: 66 },
  { title: 'Host', key: 'host', width: 170, ellipsis: { tooltip: true } },
  { title: '路径', key: 'path', ellipsis: { tooltip: true } },
  {
    title: '状态',
    key: 'status',
    width: 76,
    render: (r) => h(NTag, { size: 'small', bordered: false, type: statusType(r.status) }, () => String(r.status)),
  },
  { title: '耗时', key: 'durationMs', width: 76, render: (r) => `${r.durationMs} ms` },
  { title: '出站', key: 'bytesOut', width: 86, render: (r) => formatBytes(r.bytesOut) },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">流量</h2>
        <div class="page-subtitle">按采样率落库的请求明细；点行看详情</div>
      </div>
    </div>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-space align="center" :wrap="true">
        <n-select v-model:value="filter.minutes" :options="minutesOptions" style="width: 150px" @update:value="load" />
        <n-input v-model:value="filter.host" placeholder="Host 包含" style="width: 150px" @keyup.enter="load" />
        <n-input v-model:value="filter.ip" placeholder="IP 包含" style="width: 140px" @keyup.enter="load" />
        <n-input v-model:value="filter.path" placeholder="路径包含" style="width: 150px" @keyup.enter="load" />
        <n-input-number v-model:value="filter.status" placeholder="状态码" :min="100" :max="599" style="width: 110px" clearable />
        <n-button type="primary" @click="load">查询</n-button>
      </n-space>
    </n-card>

    <n-data-table
      :columns="columns"
      :data="rows"
      :loading="loading"
      :bordered="false"
      :max-height="560"
      :row-props="(row: TrafficLog) => ({ style: 'cursor:pointer', onClick: () => (detail = row) })"
    />

    <n-drawer :show="!!detail" :width="480" placement="right" @update:show="(v: boolean) => !v && (detail = null)">
      <n-drawer-content title="请求详情">
        <n-descriptions v-if="detail" :column="1" label-placement="left" bordered size="small">
          <n-descriptions-item label="时间">{{ formatTime(detail.ts) }}</n-descriptions-item>
          <n-descriptions-item label="IP">{{ detail.ip }}</n-descriptions-item>
          <n-descriptions-item label="方法 / 状态">{{ detail.method }} · {{ detail.status }}</n-descriptions-item>
          <n-descriptions-item label="Host">{{ detail.host }}</n-descriptions-item>
          <n-descriptions-item label="路径">{{ detail.path }}</n-descriptions-item>
          <n-descriptions-item label="查询串">{{ detail.query || '-' }}</n-descriptions-item>
          <n-descriptions-item label="站点 ID">{{ detail.siteId ?? '-' }}</n-descriptions-item>
          <n-descriptions-item label="请求 / 响应字节">{{ formatBytes(detail.bytesIn) }} / {{ formatBytes(detail.bytesOut) }}</n-descriptions-item>
          <n-descriptions-item label="耗时">{{ detail.durationMs }} ms</n-descriptions-item>
          <n-descriptions-item label="是否拦截">{{ detail.blocked ? '是' : '否' }}</n-descriptions-item>
          <n-descriptions-item label="User-Agent">{{ detail.ua || '-' }}</n-descriptions-item>
        </n-descriptions>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>
