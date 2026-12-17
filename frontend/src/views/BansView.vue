<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NCard, NDataTable, NForm, NFormItem, NInput, NInputNumber, NSelect,
  NSpace, NTag, useMessage, useDialog,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type Ban } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { formatRemain, formatTime } from '../utils/format'

const message = useMessage()
const dialog = useDialog()
const rows = ref<Ban[]>([])
const loading = ref(false)

const form = reactive({ target: '', method: 'status403', ttlSecs: 3600, reason: '' })
const checkIp = ref('')
const checkResult = ref<{ banned: boolean; ip: string } | null>(null)

const methodOptions = [
  { label: 'status403（返回 403）', value: 'status403' },
  { label: 'drop（直接断开）', value: 'drop' },
]

async function load() {
  loading.value = true
  try {
    rows.value = await api.listBans()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function addBan() {
  if (!form.target.trim()) {
    message.warning('请输入 IP 或 CIDR')
    return
  }
  try {
    await api.createBan({
      target: form.target.trim(),
      reason: form.reason,
      method: form.method,
      ttlSecs: form.ttlSecs ?? 0,
    })
    message.success('已封禁')
    form.target = ''
    form.reason = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '封禁失败')
  }
}

function remove(row: Ban) {
  dialog.warning({
    title: '解封',
    content: `确认解封 ${row.target}？`,
    positiveText: '解封',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteBan(row.id)
        message.success('已解封')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '解封失败')
      }
    },
  })
}

async function check() {
  if (!checkIp.value.trim()) return
  try {
    checkResult.value = await api.checkBan(checkIp.value.trim())
  } catch (e) {
    message.error(e instanceof Error ? e.message : '查询失败')
  }
}

const columns: DataTableColumns<Ban> = [
  { title: '目标', key: 'target', width: 170, render: (r) => h('span', { class: 'mono' }, r.target) },
  { title: '方式', key: 'method', width: 110, render: (r) => (r.method === 'drop' ? 'drop（断开）' : '403（拦截）') },
  { title: '原因', key: 'reason', ellipsis: { tooltip: true } },
  { title: '命中', key: 'hits', width: 80, align: 'right' },
  { title: '封禁时间', key: 'createdAt', width: 160, render: (r) => formatTime(r.createdAt) },
  { title: '剩余', key: 'expiresAt', width: 90, render: (r) => formatRemain(r.expiresAt) },
  {
    title: '操作',
    key: 'actions',
    width: 80,
    render: (r) => h(NButton, { size: 'small', quaternary: true, type: 'error', onClick: () => remove(r) }, () => '解封'),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">封禁</h2>
        <div class="page-sub">按单个 IP 或 CIDR 封禁；环回地址永远放行</div>
      </div>
    </div>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-form inline label-placement="left" :show-feedback="false">
        <n-form-item label="IP / CIDR">
          <n-input v-model:value="form.target" placeholder="203.0.113.9 或 10.0.0.0/24" class="w-220px" />
        </n-form-item>
        <n-form-item label="方式">
          <n-select v-model:value="form.method" :options="methodOptions" class="w-180px" />
        </n-form-item>
        <n-form-item label="时长（秒，0=永久）">
          <n-input-number v-model:value="form.ttlSecs" :min="0" class="w-140px" />
        </n-form-item>
        <n-form-item label="原因">
          <n-input v-model:value="form.reason" placeholder="可选" class="w-160px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" @click="addBan">封禁</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-space align="center">
        <span class="muted text-13px">封禁查询</span>
        <n-input v-model:value="checkIp" placeholder="输入 IP 检查是否被封" class="w-200px" @keyup.enter="check" />
        <n-button size="small" @click="check">检查</n-button>
        <n-tag v-if="checkResult" size="small" :type="checkResult.banned ? 'error' : 'success'" :bordered="false">
          {{ checkResult.ip }} {{ checkResult.banned ? '已封禁' : '未封禁' }}
        </n-tag>
      </n-space>
    </n-card>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading" />
  </div>
</template>
