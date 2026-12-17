<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NDataTable, NDrawer, NDrawerContent, NForm, NFormItem, NInput, NInputNumber,
  NSelect, NSpace, NSwitch, NTag, useMessage, useDialog,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { api, type Rule, type RuleInput, type Site } from '../api'

const route = useRoute()
const message = useMessage()
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const dialog = useDialog()
const rows = ref<Rule[]>([])
const sites = ref<Site[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

const form = reactive<RuleInput>({
  siteId: null,
  name: '',
  enabled: true,
  priority: 100,
  matchMethod: '*',
  matchPath: '',
  action: 'block',
  target: '',
  status: 0,
})

const actionOptions = [
  { label: 'block（403 拦截）', value: 'block' },
  { label: 'redirect（跳转）', value: 'redirect' },
  { label: 'mock（直接回包）', value: 'mock' },
  { label: 'proxy（改写上游）', value: 'proxy' },
]

function resetForm() {
  editingId.value = null
  Object.assign(form, {
    siteId: localScope.value, name: '', enabled: true, priority: 100,
    matchMethod: '*', matchPath: '', action: 'block', target: '', status: 0,
  })
}

function openCreate() {
  resetForm()
  showForm.value = true
}

function openEdit(row: Rule) {
  editingId.value = row.id
  Object.assign(form, {
    siteId: row.siteId, name: row.name, enabled: row.enabled, priority: row.priority,
    matchMethod: row.matchMethod, matchPath: row.matchPath, action: row.action,
    target: row.target, status: row.status,
  })
  showForm.value = true
}

async function load() {
  loading.value = true
  try {
    const [allRules, allSites] = await Promise.all([api.listRules(), api.listSites()])
    sites.value = allSites
    rows.value = scopeId.value === null
      ? allRules
      : allRules.filter((r) => r.siteId === (scopeId.value === 0 ? null : scopeId.value))
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  try {
    if (editingId.value == null) {
      await api.createRule({ ...form })
      message.success('规则已创建')
    } else {
      await api.updateRule(editingId.value, { ...form })
      message.success('规则已更新')
    }
    showForm.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function remove(row: Rule) {
  dialog.warning({
    title: '删除规则',
    content: `确认删除「${row.name}」？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteRule(row.id)
        message.success('已删除')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    },
  })
}

function siteName(id: number | null | undefined) {
  if (id == null) return '全局'
  return sites.value.find((s) => s.id === id)?.name ?? `#${id}`
}

const columns: DataTableColumns<Rule> = [
  { title: '优先级', key: 'priority', width: 76 },
  { title: '名称', key: 'name', width: 150 },
  { title: '站点', key: 'siteId', width: 110, render: (r) => siteName(r.siteId) },
  { title: '方法', key: 'matchMethod', width: 80 },
  { title: '路径前缀', key: 'matchPath', render: (r) => r.matchPath || '*' },
  {
    title: '动作',
    key: 'action',
    width: 90,
    render: (r) => h(NTag, { size: 'small', bordered: false, type: r.action === 'block' ? 'error' : 'info' }, () => r.action),
  },
  { title: '目标', key: 'target', ellipsis: { tooltip: true }, render: (r) => r.target || '-' },
  {
    title: '状态',
    key: 'enabled',
    width: 76,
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
        <h2 class="page-title">规则</h2>
        <div class="page-subtitle">方法 + 路径前缀命中后执行动作；更长前缀优先，同长度按优先级升序</div>
      </div>
      <n-button type="primary" @click="openCreate">新建规则</n-button>
    </div>

    <n-data-table :columns="columns" :data="rows" :loading="loading" :bordered="false" />

    <n-drawer v-model:show="showForm" :width="480" placement="right">
      <n-drawer-content :title="editingId == null ? '新建规则' : '编辑规则'">
        <n-form label-placement="top">
          <n-form-item label="名称">
            <n-input v-model:value="form.name" placeholder="例如 block-admin" />
          </n-form-item>
          <n-form-item label="作用站点">
            <n-select
              v-model:value="form.siteId"
              clearable
              placeholder="留空 = 全局"
              :options="sites.map((s) => ({ label: s.name, value: s.id }))"
            />
          </n-form-item>
          <n-form-item label="匹配方法（* 表示任意）">
            <n-input v-model:value="form.matchMethod" placeholder="* / GET / POST" />
          </n-form-item>
          <n-form-item label="路径前缀（留空 = 任意路径）">
            <n-input v-model:value="form.matchPath" placeholder="/admin" />
          </n-form-item>
          <n-form-item label="动作">
            <n-select v-model:value="form.action" :options="actionOptions" />
          </n-form-item>
          <n-form-item v-if="form.action === 'redirect'" label="跳转地址">
            <n-input v-model:value="form.target" placeholder="https://example.com/new" />
          </n-form-item>
          <n-form-item v-if="form.action === 'mock'" label="响应体">
            <n-input v-model:value="form.target" type="textarea" :rows="4" placeholder='{"ok":true}' />
          </n-form-item>
          <n-form-item v-if="form.action === 'proxy'" label="上游地址">
            <n-input v-model:value="form.target" placeholder="http://127.0.0.1:9000" />
          </n-form-item>
          <n-form-item v-if="form.action === 'redirect' || form.action === 'mock'" label="状态码">
            <n-input-number v-model:value="form.status" :min="0" :max="599" class="w-full" />
          </n-form-item>
          <n-form-item label="优先级（数值小优先）">
            <n-input-number v-model:value="form.priority" :min="0" class="w-full" />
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
