<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NAlert, NButton, NCard, NCheckbox, NDataTable, NForm, NFormItem, NInput, NInputNumber,
  NSpace, NTag, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import { api, type ApiKey } from '../api'
import { formatRemain, formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'

const message = useMessage()
const ui = useUiStore()
const confirmDanger = useConfirmDanger()
const rows = ref<ApiKey[]>([])
const loading = ref(false)
const freshKey = ref('')

/** 与后端 admin/apikeys.rs::RESOURCES 对齐（含账号与密钥自身） */
const RESOURCES = ['sites', 'rules', 'bans', 'traffic', 'certs', 'settings', 'users', 'apikeys']
const RESOURCE_LABEL: Record<string, string> = {
  sites: '站点',
  rules: '规则',
  bans: '封禁',
  traffic: '流量',
  certs: '证书',
  settings: '设置',
  users: '账号',
  apikeys: 'API Key',
}

function scopeLabel(scope: string): string {
  if (scope === 'admin') return '全部读写'
  if (scope === 'read') return '全部只读'
  const [res, level] = scope.split(':')
  return `${RESOURCE_LABEL[res] ?? res} · ${level === 'write' ? '写' : '读'}`
}

/** 勾选矩阵：写权限隐含读，取消写时如果读还勾着就降级为读。 */
function has(res: string, level: 'read' | 'write') {
  return form.scopes.includes(`${res}:${level}`) || (level === 'read' && form.scopes.includes(`${res}:write`))
}
function toggle(res: string, level: 'read' | 'write', on: boolean) {
  const read = `${res}:read`
  const write = `${res}:write`
  const readBefore = form.scopes.includes(read)
  form.scopes = form.scopes.filter((s) => s !== read && s !== write)
  if (level === 'write') {
    if (on) form.scopes.push(write)
    else if (readBefore) form.scopes.push(read)
  } else if (on) {
    form.scopes.push(read)
  }
  // 去掉 admin/read 这种粗粒度选择：矩阵一旦动过，就以细粒度为准
  form.scopes = form.scopes.filter((s) => s !== 'admin' && s !== 'read')
}
function setAll(mode: 'admin' | 'read' | 'none') {
  form.scopes = mode === 'none' ? [] : [mode]
}
function unlocked() {
  return !form.scopes.includes('admin') && !form.scopes.includes('read')
}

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
  if (!ui.canWrite) return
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
  confirmDanger({
    title: '吊销密钥',
    objectName: row.name,
    intro: `吊销「${row.name}」？`,
    positiveText: '吊销',
    impacts: ['使用这把密钥的调用会立即 401，且不能撤销。'],
    onConfirm: async () => {
      await api.deleteApiKey(row.id)
      message.success('已吊销')
      await load()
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
  { title: '前缀', key: 'prefix', width: 150, render: (r) => h('span', { class: 'mono' }, r.prefix) },
  {
    title: '权限',
    key: 'scopes',
    width: 150,
    render: (r) => h(NSpace, { size: 4 }, () =>
      r.scopes.map((s) => h(NTag, { size: 'small', bordered: false, type: s === 'admin' ? 'info' : 'default' }, () => scopeLabel(s))),
    ),
  },
  { title: '最近使用', key: 'lastUsedAt', width: 180, render: (r) => (r.lastUsedAt ? formatTime(r.lastUsedAt) : '从未') },
  { title: '有效期', key: 'expiresAt', width: 100, render: (r) => (r.expiresAt ? formatRemain(r.expiresAt) : '永久') },
  { title: '创建时间', key: 'createdAt', width: 180, render: (r) => formatTime(r.createdAt) },
  {
    title: '操作',
    key: 'actions',
    width: 90,
    render: (r) => h(NButton, { size: 'tiny', quaternary: true, type: 'error', disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => remove(r) }, () => '吊销'),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">API Key</h2>
        <div class="page-sub">给外部系统的长期凭据：库里只存哈希，明文只显示一次</div>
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
      <n-form inline label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <n-form-item label="名称">
          <n-input v-model:value="form.name" placeholder="例如 ci-deploy" class="w-180px" />
        </n-form-item>
        <n-form-item label="权限">
          <n-space vertical :size="6">
            <n-space :size="6">
              <n-button size="tiny" @click="setAll('admin')">全部读写</n-button>
              <n-button size="tiny" @click="setAll('read')">全部只读</n-button>
              <n-button size="tiny" quaternary @click="setAll('none')">清空</n-button>
            </n-space>
            <div v-if="!unlocked()" class="hint">
              当前是粗粒度（{{ form.scopes.join(', ' ) || '未选择' }}）；勾选下面任意一项即切换为细粒度
            </div>
            <div class="matrix">
              <div v-for="res in RESOURCES" :key="res" class="matrix-row">
                <span class="matrix-name">{{ RESOURCE_LABEL[res] ?? res }}</span>
                <n-checkbox :checked="has(res, 'read')" @update:checked="(v: boolean) => toggle(res, 'read', v)">读</n-checkbox>
                <n-checkbox :checked="has(res, 'write')" @update:checked="(v: boolean) => toggle(res, 'write', v)">写</n-checkbox>
              </div>
            </div>
          </n-space>
        </n-form-item>
        <n-form-item label="有效天数（0=永久）">
          <n-input-number v-model:value="form.expiresInDays" :min="0" class="w-130px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" @click="create">生成密钥</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <ResponsiveTable
      :columns="columns"
      :data="rows"
      :loading="loading"
      empty-title="还没有 API Key"
      empty-description="在上方填名称、勾选权限后生成密钥；明文只显示一次。"
    >
      <template #card="{ row }">
        <div class="list-card">
          <div class="list-top">
            <span class="list-name">{{ row.name }}</span>
            <span class="mono hint">{{ row.prefix }}</span>
          </div>
          <div class="row">
            <n-tag v-for="s in row.scopes" :key="s" size="small" :bordered="false">{{ scopeLabel(s) }}</n-tag>
          </div>
          <div class="hint">
            有效期 {{ row.expiresAt ? formatRemain(row.expiresAt) : '永久' }} · 最近使用
            {{ row.lastUsedAt ? formatTime(row.lastUsedAt) : '从未' }}
          </div>
          <div class="list-ops" @click.stop>
            <n-button v-if="ui.canWrite" size="tiny" quaternary type="error" @click="remove(row)">吊销</n-button>
          </div>
        </div>
      </template>
    </ResponsiveTable>
  </div>
</template>

<style scoped>
.matrix { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 18px; }
.matrix-row { display: flex; align-items: center; gap: 10px; }
.matrix-name { width: 46px; font-size: var(--fs-md); color: var(--ink-2); }
</style>