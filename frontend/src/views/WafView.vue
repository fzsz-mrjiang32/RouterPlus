<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NForm, NFormItem, NInput, NModal, NSelect,
  NSpace, NSwitch, NTag, useDialog, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { useRoute } from 'vue-router'
import { ShieldAlert } from '@lucide/vue'
import { api, type Site, type WafRule, type WafRuleInput } from '../api'
import ResponsiveTable from '../components/ResponsiveTable.vue'

const route = useRoute()
const message = useMessage()
const dialog = useDialog()

const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const rows = ref<WafRule[]>([])
const sites = ref<Site[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)
const kindFilter = ref<'all' | WafRuleInput['kind']>('all')

const form = reactive<WafRuleInput>({
  name: '',
  enabled: true,
  kind: 'path',
  pattern: '',
  action: 'block',
  siteId: null,
})

const kindOptions = [
  { label: '路径包含（区分大小写）', value: 'path' },
  { label: '查询串包含（忽略大小写）', value: 'query' },
  { label: 'User-Agent 包含（忽略大小写）', value: 'ua' },
  { label: '来源 IP / CIDR', value: 'ip' },
]

const kindHint: Record<string, string> = {
  path: '请求路径里只要包含这段文字就命中，例如 /.env、/wp-admin',
  query: '查询串（? 之后）包含即命中，不区分大小写',
  ua: 'User-Agent 包含即命中，例如 sqlmap、masscan',
  ip: '单个 IP 或 CIDR，例如 203.0.113.9、10.0.0.0/8',
}

const kindLabel: Record<string, string> = { path: '路径', query: '查询串', ua: 'UA', ip: 'IP' }

/** 常用规则模板：只是把表单填好，保存的仍是普通规则 */
const presets = [
  { label: '敏感文件 .env', kind: 'path', pattern: '/.env', name: '敏感文件 .env' },
  { label: 'WordPress 扫描', kind: 'path', pattern: '/wp-admin', name: 'WordPress 扫描' },
  { label: 'SQL 注入', kind: 'query', pattern: 'union select', name: 'SQL 注入' },
  { label: '脚本注入', kind: 'query', pattern: '<script', name: '脚本注入' },
  { label: '扫描器 sqlmap', kind: 'ua', pattern: 'sqlmap', name: '扫描器 sqlmap' },
  { label: '内网来源', kind: 'ip', pattern: '10.0.0.0/8', name: '内网来源' },
] as const

const filtered = computed(() =>
  kindFilter.value === 'all' ? rows.value : rows.value.filter((r) => r.kind === kindFilter.value),
)

const siteOptions = computed(() => [
  { label: '全局（所有站点继承）', value: 0 },
  ...sites.value.filter((s) => !s.system).map((s) => ({ label: s.name, value: s.id })),
])

function scopeName(id: number | null | undefined) {
  if (id == null) return '全局'
  return sites.value.find((s) => s.id === id)?.name ?? `#${id}`
}

function reset() {
  editingId.value = null
  Object.assign(form, {
    name: '',
    enabled: true,
    kind: 'path',
    pattern: '',
    action: 'block',
    siteId: localScope.value,
  })
}

function openCreate() {
  reset()
  showForm.value = true
}

function applyPreset(preset: (typeof presets)[number]) {
  reset()
  Object.assign(form, { name: preset.name, kind: preset.kind, pattern: preset.pattern })
  showForm.value = true
}

function openEdit(row: WafRule) {
  editingId.value = row.id
  Object.assign(form, {
    name: row.name,
    enabled: row.enabled,
    kind: row.kind,
    pattern: row.pattern,
    action: row.action,
    siteId: row.siteId ?? null,
  })
  showForm.value = true
}

async function load() {
  loading.value = true
  try {
    const [allWaf, allSites] = await Promise.all([api.listWaf(), api.listSites()])
    sites.value = allSites
    rows.value = scopeId.value === null
      ? allWaf
      : allWaf.filter((w) => w.siteId === (scopeId.value === 0 ? null : scopeId.value))
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  try {
    const payload: WafRuleInput = { ...form, action: 'block', siteId: form.siteId || null }
    if (editingId.value == null) {
      await api.createWaf(payload)
      message.success('WAF 规则已创建')
    } else {
      await api.updateWaf(editingId.value, payload)
      message.success('WAF 规则已更新')
    }
    showForm.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

async function toggle(row: WafRule, enabled: boolean) {
  try {
    await api.updateWaf(row.id, {
      name: row.name,
      enabled,
      kind: row.kind,
      pattern: row.pattern,
      action: 'block',
      siteId: row.siteId ?? null,
    })
    row.enabled = enabled
    message.success(enabled ? '已启用' : '已停用')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '更新失败')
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
  { title: '名称', key: 'name', width: 170 },
  {
    title: '类型',
    key: 'kind',
    width: 90,
    render: (r) => h(NTag, { size: 'small', bordered: false }, () => kindLabel[r.kind ?? ''] ?? r.kind),
  },
  {
    title: '匹配内容',
    key: 'pattern',
    render: (r) => h('span', { class: 'mono' }, r.pattern),
  },
  { title: '作用域', key: 'siteId', width: 120, render: (r) => scopeName(r.siteId) },
  {
    title: '状态',
    key: 'enabled',
    width: 80,
    render: (r) =>
      h(NSwitch, {
        value: r.enabled,
        size: 'small',
        'onUpdate:value': (v: boolean) => toggle(r, v),
      }),
  },
  {
    title: '操作',
    key: 'actions',
    width: 120,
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
    <div class="page-head">
      <div>
        <h2 class="page-title">WAF</h2>
        <div class="page-sub">命中即 403；IP / 路径 / 查询串 / UA 四种匹配</div>
      </div>
      <n-button type="primary" @click="openCreate">新建规则</n-button>
    </div>

    <div class="presets">
      <span class="presets-label">模板</span>
      <button v-for="p in presets" :key="p.label" type="button" class="preset" @click="applyPreset(p)">
        {{ p.label }}
      </button>
    </div>

    <div class="toolbar">
      <n-select
        v-model:value="kindFilter"
        size="small"
        class="w-150px"
        :options="[
          { label: '全部类型', value: 'all' },
          { label: '路径', value: 'path' },
          { label: '查询串', value: 'query' },
          { label: 'UA', value: 'ua' },
          { label: 'IP', value: 'ip' },
        ]"
      />
      <span class="hint">共 {{ filtered.length }} 条</span>
    </div>

    <ResponsiveTable :columns="columns" :data="filtered" :loading="loading">
      <template #card="{ row }">
        <div class="waf-card">
          <div class="waf-top">
            <span class="waf-name">{{ row.name }}</span>
            <n-tag size="small" :bordered="false">{{ kindLabel[row.kind ?? ''] ?? row.kind }}</n-tag>
          </div>
          <div class="waf-pattern mono">{{ row.pattern }}</div>
          <div class="waf-foot">
            <span class="hint">{{ scopeName(row.siteId) }}</span>
            <div class="row" @click.stop>
              <n-switch :value="row.enabled" size="small" @update:value="(v: boolean) => toggle(row, v)" />
              <n-button size="tiny" quaternary @click="openEdit(row)">编辑</n-button>
              <n-button size="tiny" quaternary type="error" @click="remove(row)">删除</n-button>
            </div>
          </div>
        </div>
      </template>
    </ResponsiveTable>

    <div v-if="!loading && !rows.length" class="empty">
      <ShieldAlert :size="20" :stroke-width="1.6" />
      <div>还没有 WAF 规则。可以从上面的模板开始，或新建一条。</div>
    </div>

    <n-modal v-model:show="showForm" preset="card" class="form-modal" :title="editingId == null ? '新建WAF 规则' : '编辑WAF 规则'">
      
        <n-form label-placement="top">
          <n-form-item label="名称">
            <n-input v-model:value="form.name" placeholder="例如 敏感文件 .env" />
          </n-form-item>
          <n-form-item label="类型">
            <n-select v-model:value="form.kind" :options="kindOptions" />
          </n-form-item>
          <div class="hint mb-12px">{{ kindHint[form.kind ?? 'path'] }}</div>
          <n-form-item label="匹配内容">
            <n-input
              v-model:value="form.pattern"
              :placeholder="form.kind === 'ip' ? '203.0.113.9 或 10.0.0.0/8' : form.kind === 'ua' ? 'sqlmap' : '.env'"
            />
          </n-form-item>
          <n-form-item label="作用域">
            <n-select v-model:value="form.siteId" :options="siteOptions" :disabled="localScope !== null" />
          </n-form-item>
          <n-form-item label="命中动作">
            <n-tag :bordered="false" type="error">403 拦截</n-tag>
          </n-form-item>
          <n-form-item label="启用">
            <n-switch v-model:value="form.enabled" />
          </n-form-item>
        </n-form>
        <template #footer>
          <n-space>
            <n-button type="primary" :loading="loading" @click="save">保存</n-button>
            <n-button @click="showForm = false">取消</n-button>
          </n-space>
        </template>
      </n-modal>
  </div>
</template>

<style scoped>
.presets {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: var(--sp-3);
}
.presets-label {
  font-size: var(--fs-xs);
  color: var(--muted);
}
@media (max-width: 900px) {
  .presets {
    flex-wrap: nowrap;
    overflow-x: auto;
    padding-bottom: var(--sp-1);
  }
  .preset {
    flex: none;
  }
}
.preset {
  padding: var(--sp-1) var(--sp-2);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-pill);
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), color var(--dur) var(--ease);
}
.preset:hover {
  border-color: var(--brand-line);
  color: var(--brand);
}
.toolbar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: var(--sp-2);
}
.waf-card {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}
.waf-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.waf-name {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--ink);
}
.waf-pattern {
  font-size: var(--fs-sm);
  color: var(--ink-2);
  word-break: break-all;
}
.waf-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--sp-2);
}
</style>
