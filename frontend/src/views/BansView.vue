<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NCard, NDataTable, NForm, NFormItem, NInput, NInputNumber, NModal, NSelect,
  NSpace, NTag, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type Ban } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import { formatRemain, formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'

const message = useMessage()
const ui = useUiStore()
const confirmDanger = useConfirmDanger()
const rows = ref<Ban[]>([])
const loading = ref(false)
const showBan = ref(false)

const form = reactive({ target: '', method: 'status403', ttlSecs: 3600, reason: '' })
const checkIp = ref('')
const checkResult = ref<{ banned: boolean; ip: string } | null>(null)

const methodOptions = [
  { label: '直接返回 403', value: 'status403' },
  { label: '掐断连接', value: 'drop' },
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
  if (!ui.canWrite) return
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
    showBan.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '封禁失败')
  }
}

function remove(row: Ban) {
  confirmDanger({
    title: '解封',
    objectName: row.target,
    intro: `解封「${row.target}」？`,
    positiveText: '解封',
    impacts: ['解封后这个 IP 或网段会立即恢复访问，且不能撤销。'],
    onConfirm: async () => {
      await api.deleteBan(row.id)
      message.success('已解封')
      await load()
    },
  })
}

async function check() {
  if (!checkIp.value.trim()) {
    message.warning('先填一个 IP')
    return
  }
  try {
    checkResult.value = await api.checkBan(checkIp.value.trim())
  } catch (e) {
    message.error(e instanceof Error ? e.message : '查询失败')
  }
}

const columns: DataTableColumns<Ban> = [
  { title: '目标', key: 'target', width: 170, render: (r) => h('span', { class: 'mono' }, r.target) },
  { title: '方式', key: 'method', width: 110, render: (r) => (r.method === 'drop' ? '掐断连接' : '直接返回 403') },
  { title: '原因', key: 'reason', ellipsis: { tooltip: true } },
  { title: '命中', key: 'hits', width: 80, align: 'right' },
  { title: '封禁时间', key: 'createdAt', width: 160, render: (r) => formatTime(r.createdAt) },
  { title: '剩余', key: 'expiresAt', width: 90, render: (r) => formatRemain(r.expiresAt) },
  {
    title: '操作',
    key: 'actions',
    width: 80,
    render: (r) => h(NButton, { size: 'small', quaternary: true, type: 'error', disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => remove(r) }, () => '解封'),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">封禁</h2>
        <div class="page-sub">按 IP 或网段封禁；本机地址永远不封</div>
      </div>
      <n-button type="primary" :disabled="!ui.canWrite" title="只读账号不能修改" @click="showBan = true">新建封禁</n-button>
    </div>

    <n-modal v-model:show="showBan" preset="card" title="新建封禁" class="form-modal">
      <n-form label-placement="top" :show-feedback="false">
        <n-form-item label="IP / CIDR">
          <n-input v-model:value="form.target" placeholder="203.0.113.9 或 10.0.0.0/24" />
        </n-form-item>
        <n-form-item label="处理方式">
          <n-select v-model:value="form.method" :options="methodOptions" />
        </n-form-item>
        <n-form-item label="时长（秒，0 = 永久）">
          <n-input-number v-model:value="form.ttlSecs" :min="0" class="w-full" />
        </n-form-item>
        <n-form-item label="原因">
          <n-input v-model:value="form.reason" placeholder="可选" />
        </n-form-item>
      </n-form>
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showBan = false">取消</n-button>
          <n-button type="error" @click="addBan">封禁</n-button>
        </div>
      </template>
    </n-modal>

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

    <ResponsiveTable
      :columns="columns"
      :data="rows"
      :loading="loading"
      empty-title="还没有封禁"
      empty-description="封禁按 IP 或网段生效；本机地址永远不封。"
    />
  </div>
</template>

<style scoped>
.mb-12px { margin-bottom: var(--sp-3); }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 640px) {
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
