<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NAlert, NButton, NCard, NDataTable, NForm, NFormItem, NInput, NInputNumber,
  NSelect, NSpace, NTag, useDialog, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type ApiKey } from '../api'
import { formatRemain, formatTime } from '../utils/format'

const message = useMessage()
const dialog = useDialog()
const rows = ref<ApiKey[]>([])
const loading = ref(false)
const freshKey = ref('')

const RESOURCES = ['sites', 'rules', 'waf', 'bans', 'traffic', 'certs', 'settings']
const scopeOptions = [
  { label: 'admin（全部读写）', value: 'admin' },
  { label: 'read（全部只读）', value: 'read' },
  ...RESOURCES.flatMap((r) => [
    { label: `${r}:read（只读）`, value: `${r}:read` },
    { label: `${r}:write（可写，含读）`, value: `${r}:write` },
  ]),
]

const form = reactive({ name: '', scopes: [] as string[], expiresInDays: 0 })

async function load() {
  loading.value = true
  try {
    rows.value = await api.listApiKeys()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function create() {
  if (!form.name.trim()) return message.warning('请输入名称')
  if (!form.scopes.length) return message.warning('至少选择一个 scope')
  try {
    const created = await api.createApiKey({
      name: form.name.trim(),
      scopes: form.scopes,
      expiresInDays: form.expiresInDays || 0,
    })
    freshKey.value = created.key
    form.name = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '创建失败')
  }
}

function remove(row: ApiKey) {
  dialog.warning({
    title: '吊销密钥',
    content: `确认吊销「${row.name}」？使用它的调用会立即 401。`,
    positiveText: '吊销',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteApiKey(row.id)
        message.success('已吊销')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '吊销失败')
      }
    },
  })
}

async function copyKey() {
  try {
    await navigator.clipboard.writeText(freshKey.value)
    message.success('已复制')
  } catch {
    message.warning('复制失败，请手动选中')
  }
}

const columns: DataTableColumns<ApiKey> = [
  { title: '名称', key: 'name', width: 160 },
  { title: '前缀', key: 'prefix', width: 150 },
  {
    title: '权限',
    key: 'scopes',
    width: 150,
    render: (r) => h(NSpace, { size: 4 }, () =>
      r.scopes.map((s) => h(NTag, { size: 'small', bordered: false, type: s === 'admin' ? 'info' : 'default' }, () => s)),
    ),
  },
  { title: '最近使用', key: 'lastUsedAt', width: 180, render: (r) => (r.lastUsedAt ? formatTime(r.lastUsedAt) : '从未') },
  { title: '有效期', key: 'expiresAt', width: 100, render: (r) => (r.expiresAt ? formatRemain(r.expiresAt) : '永久') },
  { title: '创建时间', key: 'createdAt', width: 180, render: (r) => formatTime(r.createdAt) },
  {
    title: '操作',
    key: 'actions',
    width: 90,
    render: (r) => h(NButton, { size: 'tiny', quaternary: true, type: 'error', onClick: () => remove(r) }, () => '吊销'),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">API Key</h2>
        <div class="page-subtitle">给外部系统的长期凭据：库里只存哈希，明文只显示一次</div>
      </div>
    </div>

    <n-alert v-if="freshKey" type="success" class="mb-12px" title="密钥已生成，请立刻保存（只显示这一次）">
      <n-space align="center">
        <code class="mono">{{ freshKey }}</code>
        <n-button size="tiny" @click="copyKey">复制</n-button>
        <n-button size="tiny" quaternary @click="freshKey = ''">我已保存</n-button>
      </n-space>
    </n-alert>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-form inline label-placement="left" :show-feedback="false">
        <n-form-item label="名称">
          <n-input v-model:value="form.name" placeholder="例如 ci-deploy" style="width: 180px" />
        </n-form-item>
        <n-form-item label="权限">
          <n-select v-model:value="form.scopes" multiple :options="scopeOptions" style="width: 220px" />
        </n-form-item>
        <n-form-item label="有效天数（0=永久）">
          <n-input-number v-model:value="form.expiresInDays" :min="0" style="width: 130px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" @click="create">生成密钥</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <n-data-table :columns="columns" :data="rows" :loading="loading" :bordered="false" />
  </div>
</template>