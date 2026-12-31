<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import {
  NButton, NDataTable, NForm, NFormItem, NInput, NInputNumber, NModal,
  NSelect, NSpace, NSwitch, NTag, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { GripVertical } from '@lucide/vue'
import { useRoute } from 'vue-router'
import { api, type Rule, type RuleInput, type Site } from '../api'
import CodeEditor, { type CodeLanguage } from '../components/CodeEditor.vue'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'

const route = useRoute()
const message = useMessage()
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const ui = useUiStore()
const confirmDanger = useConfirmDanger()
const latest = useLatest()
const rows = ref<Rule[]>([])
const sites = ref<Site[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

/** mock 响应体的语法；只在本地记忆，不写进规则模型 */
type CondKind = 'ip' | 'path' | 'ua' | 'query' | 'country' | 'asn' | 'bot_score'
const condRows = ref<{ kind: CondKind; value: string }[]>([])
const COND_LABELS: Record<CondKind, string> = {
  ip: '来源 IP / CIDR',
  path: '路径包含',
  ua: 'UA 包含',
  query: '查询串包含',
  country: '国家（ISO 两位）',
  asn: 'ASN',
  bot_score: '爬虫评分 ≥',
}
const COND_PLACEHOLDER: Record<CondKind, string> = {
  ip: '203.0.113.9 或 10.0.0.0/8',
  path: '/.env',
  ua: 'sqlmap',
  query: 'union select',
  country: 'CN（unknown 不会命中）',
  asn: 'AS13335 或 13335',
  bot_score: '70',
}

/** 改写步骤（ADR 0006）：有序数组，只对 proxy 生效；保存时序列化成 JSON 字符串 */
type RewriteTarget = 'req.header' | 'req.path' | 'resp.header' | 'resp.status'
const rewriteRows = ref<{ target: string; op: string; name: string; value: string }[]>([])
const REWRITE_TARGETS: Record<string, string> = {
  'req.header': '请求头',
  'req.path': '路径前缀',
  'resp.header': '响应头',
  'resp.status': '响应状态码',
}
const REWRITE_VALUE_PLACEHOLDER: Record<string, string> = {
  'req.header': '新值',
  'req.path': '/v2（替换路径前缀）',
  'resp.header': '新值',
  'resp.status': '503',
}

function parseRewrite(raw?: string) {
  try {
    const list = JSON.parse(raw ?? '[]') as {
      target: RewriteTarget
      op?: string
      name?: string
      value?: string
    }[]
    return Array.isArray(list)
      ? list.map((s) => ({
          target: String(s.target),
          op: s.op === 'remove' ? 'remove' : 'set',
          name: s.name ?? '',
          value: s.value ?? '',
        }))
      : []
  } catch {
    return []
  }
}

function addRewrite() {
  rewriteRows.value.push({ target: 'req.header', op: 'set', name: '', value: '' })
}

function removeRewrite(index: number) {
  rewriteRows.value.splice(index, 1)
}

function moveRewrite(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= rewriteRows.value.length) return
  const [moved] = rewriteRows.value.splice(index, 1)
  rewriteRows.value.splice(target, 0, moved)
}

/** 序列化：req.path / resp.status 不带 name；set 必须有值 */
function serializeRewrite(): string {
  return JSON.stringify(
    rewriteRows.value
      .filter((s: { target: string; name: string }) => (s.target === 'req.header' || s.target === 'resp.header' ? !!s.name.trim() : true))
      .map((s: { target: string; op: string; name: string; value: string }) =>
        s.target === 'req.header' || s.target === 'resp.header'
          ? { target: s.target, op: s.op === 'remove' ? 'remove' : 'set', name: s.name.trim(), value: s.value.trim() }
          : { target: s.target, op: s.target === 'req.path' ? 'replacePrefix' : 'set', value: s.value.trim() },
      ),
  )
}

function parseConditions(raw?: string) {
  try {
    const list = JSON.parse(raw ?? '[]') as { kind: CondKind; value: string }[]
    return Array.isArray(list) ? list.filter((c) => c.kind && c.value) : []
  } catch {
    return []
  }
}

function addCond() {
  condRows.value.push({ kind: 'ua', value: '' })
}

function removeCond(index: number) {
  condRows.value.splice(index, 1)
}

const mockLang = ref<CodeLanguage>('json')
const mockInvalid = ref(false)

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
  rewrite: '[]',
})

/** CodeEditor 需要确定的字符串；RuleInput.target 在类型上是可选的 */
const mockBody = computed({
  get: () => form.target ?? '',
  set: (value: string) => {
    form.target = value
  },
})

const actionOptions = [
  { label: '拦截', value: 'block' },
  { label: '跳转', value: 'redirect' },
  { label: '直接返回', value: 'mock' },
  { label: '改写上游', value: 'proxy' },
]
const ACTION_LABELS: Record<string, string> = {
  block: '拦截', redirect: '跳转', mock: '直接返回', proxy: '改写上游',
}

function resetForm() {
  editingId.value = null
  Object.assign(form, {
    siteId: localScope.value, name: '', enabled: true, priority: 100,
    matchMethod: '*', matchPath: '', action: 'block', target: '', status: 0,
    conditions: '[]', rewrite: '[]',
  })
  condRows.value = []
  rewriteRows.value = []
}

function openCreate() {
  resetForm()
  mockLang.value = 'json'
  mockInvalid.value = false
  showForm.value = true
}

function detectLang(text: string): CodeLanguage {
  const t = text.trim()
  if (t.startsWith('<?xml')) return 'xml'
  if (t.startsWith('<')) return 'html'
  return 'json'
}

function openEdit(row: Rule) {
  editingId.value = row.id
  mockLang.value = detectLang(row.target)
  mockInvalid.value = false
  condRows.value = parseConditions(row.conditions)
  rewriteRows.value = parseRewrite(row.rewrite)
  Object.assign(form, {
    siteId: row.siteId, name: row.name, enabled: row.enabled, priority: row.priority,
    matchMethod: row.matchMethod, matchPath: row.matchPath, action: row.action,
    target: row.target, status: row.status,
  })
  showForm.value = true
}

async function load() {
  const id = latest.nextId()
  loading.value = true
  try {
    const [allRules, allSites] = await Promise.all([api.listRules(), api.listSites()])
    if (!latest.isLatest(id)) return
    sites.value = allSites
    // 站点作用域里也要列出全局规则：它们对这个站点同样生效，看不到会误以为「这个站点没有规则」
    rows.value = scopeId.value === null
      ? allRules
      : allRules.filter((r) => r.siteId === null || r.siteId === scopeId.value)
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

async function save() {
  if (!ui.canWrite) return
  // 保存期校验：JSON 模式必须先解析通过；后端还会再校验一次（422 + field）
  if (form.action === 'mock' && mockLang.value === 'json') {
    const text = mockBody.value.trim()
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        JSON.parse(text)
        mockInvalid.value = false
      } catch {
        mockInvalid.value = true
        message.error('响应体不是合法 JSON：请检查引号、逗号与括号')
        return
      }
    }
  }
  const conditions = condRows.value
    .map((c) => ({ kind: c.kind, value: c.value.trim() }))
    .filter((c) => c.value)
  form.conditions = JSON.stringify(conditions)
  form.rewrite = serializeRewrite()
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
  confirmDanger({
    title: '删除规则',
    objectName: row.name,
    impacts: ['删除后这条规则立即停止生效，且不能撤销。'],
    onConfirm: async () => {
      await api.deleteRule(row.id)
      message.success('已删除')
      await load()
    },
  })
}

function siteName(id: number | null | undefined) {
  if (id == null) return '全局'
  return sites.value.find((s) => s.id === id)?.name ?? `#${id}`
}

/** 拖拽排序：放下时按当前可见顺序一次性提交，priority 由后端重写 */
const dragId = ref<number | null>(null)

async function dropOn(target: Rule) {
  if (!ui.canWrite) return
  const from = dragId.value
  dragId.value = null
  if (from == null || from === target.id) return
  if (locked(target)) return
  const list = [...rows.value]
  const fromIndex = list.findIndex((r) => r.id === from)
  const toIndex = list.findIndex((r) => r.id === target.id)
  if (fromIndex < 0 || toIndex < 0) return
  const [moved] = list.splice(fromIndex, 1)
  list.splice(toIndex, 0, moved)
  rows.value = list
  try {
    await api.reorderRules(list.map((r) => r.id))
    message.success('顺序已保存')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '排序失败')
  } finally {
    await load()
  }
}

async function move(row: Rule, delta: number) {
  if (locked(row) || !ui.canWrite) return
  const list = [...rows.value]
  const index = list.findIndex((r) => r.id === row.id)
  const target = index + delta
  if (index < 0 || target < 0 || target >= list.length) return
  const [moved] = list.splice(index, 1)
  list.splice(target, 0, moved)
  rows.value = list
  try {
    await api.reorderRules(list.map((r) => r.id))
  } catch (e) {
    message.error(e instanceof Error ? e.message : '排序失败')
  } finally {
    await load()
  }
}

/** 站点作用域里的全局规则只读展示：拖拽排序会改到所有站点的顺序。 */
function locked(row: Rule) {
  return scopeId.value !== null && scopeId.value !== 0 && row.siteId === null
}

function rowProps(row: Rule) {
  if (locked(row)) {
    return { draggable: false }
  }
  return {
    draggable: true,
    onDragstart: () => {
      dragId.value = row.id
    },
    onDragover: (e: DragEvent) => e.preventDefault(),
    onDrop: () => dropOn(row),
  }
}

const columns: DataTableColumns<Rule> = [
  {
    title: '',
    key: 'sort',
    width: 36,
    render: () => h(GripVertical, { size: 14, class: 'drag-handle' }),
  },
  { title: '优先级', key: 'priority', width: 76 },
  { title: '名称', key: 'name', width: 150 },
  {
    title: '站点',
    key: 'siteId',
    width: 130,
    render: (r) =>
      locked(r)
        ? h(NTag, { size: 'small', bordered: false, type: 'warning' }, () => '全局（只读）')
        : siteName(r.siteId),
  },
  { title: '方法', key: 'matchMethod', width: 80 },
  { title: '路径前缀', key: 'matchPath', render: (r) => r.matchPath || '*' },
  {
    title: '动作',
    key: 'action',
    width: 90,
    render: (r) => h(NTag, { size: 'small', bordered: false, type: r.action === 'block' ? 'error' : 'info' }, () => ACTION_LABELS[r.action] ?? r.action),
  },
  {
    title: '条件',
    key: 'conditions',
    width: 170,
    render: (r) => {
      const list = parseConditions(r.conditions)
      return list.length ? list.map((c) => `${COND_LABELS[c.kind] ?? c.kind} ${c.value}`).join(' · ') : '—'
    },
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
        h(NButton, { size: 'small', quaternary: true, disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => openEdit(r) }, () => '编辑'),
        h(NButton, { size: 'small', quaternary: true, type: 'error', disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => remove(r) }, () => '删除'),
      ]),
  },
]

onMounted(load)
watch(scopeId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">规则</h2>
        <div class="page-sub">方法 + 路径前缀命中后执行动作；更长前缀优先，同长度按优先级升序</div>
      </div>
      <n-button type="primary" :disabled="!ui.canWrite" title="只读账号不能修改" @click="openCreate">新建规则</n-button>
    </div>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading" :row-props="rowProps">
      <template #card="{ row }">
        <div class="rule-card">
          <div class="rule-top">
            <span class="rule-name">{{ row.name }}</span>
            <n-tag size="small" :bordered="false" :type="row.enabled ? 'success' : 'default'">
              {{ row.enabled ? '启用' : '停用' }}
            </n-tag>
          </div>
          <div class="rule-path mono">{{ row.matchMethod }} {{ row.matchPath || '*' }}</div>
          <div class="rule-meta">
            <span class="hint">{{ ACTION_LABELS[row.action] ?? row.action }} · 优先级 {{ row.priority }}</span>
            <span v-if="parseConditions(row.conditions).length" class="hint">
              条件 {{ parseConditions(row.conditions).length }}
            </span>
            <span class="hint">{{ siteName(row.siteId) }}</span>
          </div>
          <div class="rule-ops" @click.stop>
            <n-button size="tiny" quaternary :disabled="locked(row) || rows[0]?.id === row.id" @click="move(row, -1)">上移</n-button>
            <n-button size="tiny" quaternary :disabled="locked(row) || rows[rows.length - 1]?.id === row.id" @click="move(row, 1)">下移</n-button>
            <n-button size="tiny" quaternary :disabled="!ui.canWrite" title="只读账号不能修改" @click="openEdit(row)">编辑</n-button>
            <n-button v-if="ui.canWrite" size="tiny" quaternary type="error" @click="remove(row)">删除</n-button>
          </div>
        </div>
      </template>
    </ResponsiveTable>
    <div class="hint mt-10px">桌面拖动左侧手柄、手机用上移/下移调整顺序：越靠前优先级越高。</div>
    <div v-if="scopeId !== null && scopeId !== 0" class="hint mt-10px">
      站点作用域里会一并列出全局规则（对所有站点生效）；它们在这里只读，改顺序请切回全局作用域。
    </div>

    <n-modal v-model:show="showForm" preset="card" class="form-modal" :title="editingId == null ? '新建规则' : '编辑规则'">
      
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
            <div class="w-full stack">
              <n-select
                v-model:value="mockLang"
                class="w-140px"
                :options="[
                  { label: 'JSON', value: 'json' },
                  { label: 'XML', value: 'xml' },
                  { label: 'HTML', value: 'html' },
                ]"
              />
              <CodeEditor v-model="mockBody" :language="mockLang" :invalid="mockInvalid" />
            </div>
          </n-form-item>
          <n-form-item v-if="form.action === 'proxy'" label="上游地址">
            <n-input v-model:value="form.target" placeholder="http://127.0.0.1:9000" />
          </n-form-item>
          <n-form-item v-if="form.action === 'proxy'" label="改写步骤（可选，按顺序执行，回源前改请求、回源后改响应）">
            <div class="w-full stack">
              <div v-for="(step, index) in rewriteRows" :key="index" class="cond-row">
                <span class="step-no mono">{{ index + 1 }}</span>
                <n-select
                  v-model:value="step.target"
                  class="w-130px"
                  :options="(Object.keys(REWRITE_TARGETS) as RewriteTarget[]).map((k) => ({ label: REWRITE_TARGETS[k], value: k }))"
                />
                <n-select
                  v-if="step.target === 'req.header' || step.target === 'resp.header'"
                  v-model:value="step.op"
                  class="w-90px"
                  :options="[
                    { label: '设置', value: 'set' },
                    { label: '删除', value: 'remove' },
                  ]"
                />
                <n-input
                  v-if="step.target === 'req.header' || step.target === 'resp.header'"
                  v-model:value="step.name"
                  placeholder="头名（如 x-auth-user）"
                  class="w-180px"
                />
                <n-input v-model:value="step.value" :placeholder="REWRITE_VALUE_PLACEHOLDER[step.target]" class="grow" />
                <n-button size="tiny" quaternary :disabled="index === 0" @click="moveRewrite(index, -1)">↑</n-button>
                <n-button size="tiny" quaternary :disabled="index === rewriteRows.length - 1" @click="moveRewrite(index, 1)">↓</n-button>
                <n-button quaternary type="error" @click="removeRewrite(index)">删除</n-button>
              </div>
              <n-button size="small" dashed @click="addRewrite">+ 添加改写步骤</n-button>
              <div class="hint">host / content-length / 逐跳头等受保护头会在保存时被拒绝；路径前缀替换要求规则已填路径前缀。</div>
            </div>
          </n-form-item>
          <n-form-item label="触发条件（可选，全部满足才命中）">
            <div class="w-full stack">
              <div v-for="(cond, index) in condRows" :key="index" class="cond-row">
                <n-select
                  v-model:value="cond.kind"
                  class="w-150px"
                  :options="(Object.keys(COND_LABELS) as CondKind[]).map((k) => ({ label: COND_LABELS[k], value: k }))"
                />
                <n-input v-model:value="cond.value" :placeholder="COND_PLACEHOLDER[cond.kind]" class="grow" />
                <n-button quaternary type="error" @click="removeCond(index)">删除</n-button>
              </div>
              <n-button size="small" dashed @click="addCond">+ 添加条件</n-button>
            </div>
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
      </n-modal>
  </div>
</template>

<style scoped>
.drag-handle {
  color: var(--muted);
  cursor: grab;
}
.rule-card { display: flex; flex-direction: column; gap: var(--sp-1); }
.rule-top { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); }
.rule-name { font-size: var(--fs-md); font-weight: 600; color: var(--ink); }
.rule-path { font-size: var(--fs-sm); color: var(--ink-2); word-break: break-all; }
.rule-meta { display: flex; justify-content: space-between; gap: var(--sp-2); }
.rule-ops { display: flex; justify-content: flex-end; gap: var(--sp-1); margin-top: var(--sp-1); }
.cond-row { display: flex; align-items: center; gap: var(--sp-2); width: 100%; }
.cond-row .grow { flex: 1; min-width: 0; }
.step-no { width: 18px; text-align: center; color: var(--muted); font-size: var(--fs-sm); }
@media (max-width: 640px) {
  .cond-row { flex-wrap: wrap; }
  .cond-row :deep(.n-select) { width: 100%; }
}
</style>
