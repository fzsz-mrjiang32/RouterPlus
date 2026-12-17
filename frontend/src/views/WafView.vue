<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NDataTable, NDrawer, NDrawerContent, NForm, NFormItem, NInput, NSelect,
  NSpace, NSwitch, NTag, useMessage, useDialog,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api, type WafRule, type WafRuleInput } from '../api'

const route = useRoute()
const message = useMessage()
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const dialog = useDialog()
const rows = ref<WafRule[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

const form = reactive<WafRuleInput>({ name: '', enabled: true, kind: 'path', pattern: '', action: 'block' })

const kindOptions = [
  { label: 'path（路径包含）', value: 'path' },
  { label: 'query（查询串包含，忽略大小写）', value: 'query' },
  { label: 'ua（User-Agent 包含）', value: 'ua' },
  { label: 'ip（IP 或 CIDR）', value: 'ip' },
]

function openCreate() {
  editingId.value = null
  Object.assign(form, { name: '', enabled: true, kind: 'path', pattern: '', action: 'block', siteId: localScope.value })
  showForm.value = true
}

function openEdit(row: WafRule) {
  editingId.value = row.id
  Object.assign(form, { name: row.name, enabled: row.enabled, kind: row.kind, pattern: row.pattern, action: row.action })
  showForm.value = true
}

async function load() {
  loading.value = true
  try {
    const all = await api.listWaf()
    rows.value = scopeId.value === null
      ? all
      : all.filter((w) => w.siteId === (scopeId.value === 0 ? null : scopeId.value))
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  try {
    if (editingId.value == null) {
      await api.createWaf({ ...form })
      message.success('WAF 规则已创建')
    } else {
      await api.updateWaf(editingId.value, { ...form })
      message.success('WAF 规则已更新')
    }
    showForm.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function remove(row: WafRule) {
  dialog.warning({
    title: '删除 WAF 规则',
    content: `确认删除「${row.name}」？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteWaf(row.id)
        message.success('已删除')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    },
  })
}

const columns: DataTableColumns<WafRule> = [
  { title: '名称', key: 'name', width: 160 },
  { title: '类型', key: 'kind', width: 90 },
  { title: '匹配内容', key: 'pattern', ellipsis: { tooltip: true } },
  {
    title: '状态',
    key: 'enabled',
    width: 80,
    render: (r) => h(NTag, { size: 'small', bordered: false, type: r.enabled ? 'success' : 'default' }, () => (r.enabled ? '启用' : '停用')),
  },
  {
    title: '操作',
    key: 'actions',
    width: 130,
    render: (r) =>
      h(NSpace, { size: 'small' }, () => [
        h(NButton, { size: 'small', quaternary: true, onClick: () => openEdit(r) }, () => '编辑'),
        h(NButton, { size: 'small', quaternary: true, type: 'error', onClick: () => remove(r) }, () => '删除'),
      ]),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">WAF</h2>
        <div class="page-subtitle">按 IP / 路径 / 查询串 / UA 拦截请求，命中即 403</div>
      </div>
      <n-button type="primary" @click="openCreate">新建 WAF 规则</n-button>
    </div>

    <n-data-table :columns="columns" :data="rows" :loading="loading" :bordered="false" />

    <n-drawer v-model:show="showForm" :width="440" placement="right">
      <n-drawer-content :title="editingId == null ? '新建 WAF 规则' : '编辑 WAF 规则'">
        <n-form label-placement="top">
          <n-form-item label="名称">
            <n-input v-model:value="form.name" placeholder="例如 dotenv" />
          </n-form-item>
          <n-form-item label="类型">
            <n-select v-model:value="form.kind" :options="kindOptions" />
          </n-form-item>
          <n-form-item label="匹配内容">
            <n-input v-model:value="form.pattern" :placeholder="form.kind === 'ip' ? '10.0.0.0/8 或 1.2.3.4' : '.env'" />
          </n-form-item>
          <n-form-item label="启用">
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
