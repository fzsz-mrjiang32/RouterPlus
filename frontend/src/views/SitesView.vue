<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NDataTable, NDrawer, NDrawerContent, NForm, NFormItem, NInput, NInputNumber,
  NSpace, NSwitch, NSelect, NTag, useMessage, useDialog,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { useRouter } from 'vue-router'
import { api, type Site, type SiteInput } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'

const router = useRouter()
const message = useMessage()
const dialog = useDialog()
const rows = ref<Site[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

const form = reactive<SiteInput>({
  name: '',
  enabled: true,
  listenPort: null,
  serverNames: [],
  upstreamScheme: 'http',
  upstreamHost: '127.0.0.1',
  upstreamPort: 80,
  upstreamPath: '',
  cacheEnabled: false,
  cacheTtl: 60,
})
const namesText = ref('')

function resetForm() {
  editingId.value = null
  Object.assign(form, {
    name: '', enabled: true, listenPort: null, serverNames: [], upstreamScheme: 'http',
    upstreamHost: '127.0.0.1', upstreamPort: 80, upstreamPath: '', cacheEnabled: false, cacheTtl: 60,
  })
  namesText.value = ''
}

function openCreate() {
  resetForm()
  showForm.value = true
}

function openEdit(row: Site) {
  editingId.value = row.id
  Object.assign(form, {
    name: row.name,
    enabled: row.enabled,
    listenPort: row.listenPort,
    serverNames: row.serverNames,
    upstreamScheme: row.upstreamScheme,
    upstreamHost: row.upstreamHost,
    upstreamPort: row.upstreamPort,
    upstreamPath: row.upstreamPath,
    cacheEnabled: row.cacheEnabled,
    cacheTtl: row.cacheTtl,
  })
  namesText.value = row.serverNames.join(', ')
  showForm.value = true
}

async function load() {
  loading.value = true
  try {
    rows.value = await api.listSites()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  form.serverNames = namesText.value.split(',').map((s) => s.trim()).filter(Boolean)
  try {
    if (editingId.value == null) {
      await api.createSite({ ...form })
      message.success('站点已创建')
    } else {
      await api.updateSite(editingId.value, { ...form })
      message.success('站点已更新')
    }
    showForm.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function remove(row: Site) {
  dialog.warning({
    title: '删除站点',
    content: `确认删除「${row.name}」？该站点下的规则会一并删除。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteSite(row.id)
        message.success('已删除')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    },
  })
}

const columns: DataTableColumns<Site> = [
  {
    title: '名称',
    key: 'name',
    width: 160,
    render: (r) => h(NSpace, { size: 'small', align: 'center' }, () => [
      r.name,
      r.system ? h(NTag, { size: 'small', bordered: false, type: 'info' }, () => '系统') : null,
    ]),
  },
  {
    title: 'Host',
    key: 'serverNames',
    render: (r) =>
      r.system
        ? h(NTag, { size: 'small', bordered: false, type: 'info' }, () => `内置路径 ${r.upstreamPath}`)
        : r.serverNames.length
          ? h('span', { class: 'mono' }, r.serverNames.join(', '))
          : h(NTag, { size: 'small', bordered: false, type: 'warning' }, () => '兜底站点'),
  },
  {
    title: '上游',
    key: 'upstream',
    render: (r) =>
      r.system
        ? '内置服务（不代理）'
        : h(
            'span',
            { class: 'mono' },
            `${r.upstreamScheme}://${r.upstreamHost}:${r.upstreamPort}${r.upstreamPath}`,
          ),
  },
  {
    title: '缓存',
    key: 'cache',
    width: 100,
    render: (r) => (r.cacheEnabled ? `开 / ${r.cacheTtl}s` : '关'),
  },
  {
    title: '状态',
    key: 'enabled',
    width: 80,
    render: (r) => h(NTag, { size: 'small', bordered: false, type: r.enabled ? 'success' : 'default' }, () => (r.enabled ? '启用' : '停用')),
  },
  {
    title: '操作',
    key: 'actions',
    width: 210,
    render: (r) =>
      r.system
        ? h(NTag, { size: 'small', bordered: false }, () => '只读 · 不可删除')
        : h(NSpace, { size: 'small' }, () => [
            h(NButton, { size: 'small', quaternary: true, type: 'primary', onClick: () => router.push(`/sites/${r.id}`) }, () => '规则 / WAF'),
            h(NButton, { size: 'small', quaternary: true, onClick: () => openEdit(r) }, () => '编辑'),
            h(NButton, { size: 'small', quaternary: true, type: 'error', onClick: () => remove(r) }, () => '删除'),
          ]),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">站点</h2>
        <div class="page-sub">按 Host 把请求转发到上游；规则 / WAF / 证书在站点内配置，未配置的继承全局</div>
      </div>
      <n-space>
        <n-button tertiary @click="router.push('/sites/0')">全局规则 / WAF</n-button>
        <n-button type="primary" @click="openCreate">新建站点</n-button>
      </n-space>
    </div>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading" />

    <n-drawer v-model:show="showForm" :width="480" placement="right">
      <n-drawer-content :title="editingId == null ? '新建站点' : '编辑站点'">
        <n-form label-placement="top">
          <n-form-item label="名称">
            <n-input v-model:value="form.name" placeholder="例如 demo" />
          </n-form-item>
          <n-form-item label="Host（逗号分隔，支持 *.example.com）">
            <n-input v-model:value="namesText" placeholder="test.local, *.test.local" />
          </n-form-item>
          <n-form-item label="上游协议">
            <n-select v-model:value="form.upstreamScheme" :options="[{ label: 'http', value: 'http' }, { label: 'https', value: 'https' }]" />
          </n-form-item>
          <n-form-item label="上游主机">
            <n-input v-model:value="form.upstreamHost" placeholder="127.0.0.1 或 example.com" />
          </n-form-item>
          <n-form-item label="上游端口">
            <n-input-number v-model:value="form.upstreamPort" :min="1" :max="65535" class="w-full" />
          </n-form-item>
          <n-form-item label="上游基础路径（可选）">
            <n-input v-model:value="form.upstreamPath" placeholder="/base" />
          </n-form-item>
          <n-form-item label="监听端口（留空 = 任意）">
            <n-input-number v-model:value="form.listenPort" :min="1" :max="65535" clearable class="w-full" />
          </n-form-item>
          <n-form-item label="启用响应缓存">
            <n-switch v-model:value="form.cacheEnabled" />
          </n-form-item>
          <n-form-item v-if="form.cacheEnabled" label="缓存 TTL（秒）">
            <n-input-number v-model:value="form.cacheTtl" :min="1" class="w-full" />
          </n-form-item>
          <n-form-item label="启用站点">
            <n-switch v-model:value="form.enabled" />
          </n-form-item>
        </n-form>
        <template #footer>
          <n-space>
            <n-button type="primary" @click="save">保存</n-button>
            <n-button @click="showForm = false">取消</n-button>
          </n-space>
        </template>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>
