<script setup lang="ts">
/** Pages：站点作用域过滤 + 空状态双按钮 + dir 空告警 + 同域名站点提示 + 协议判定。 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NAlert, NButton, NForm, NFormItem, NInput, NModal, NSelect, NSpin, NSwitch, useMessage } from 'naive-ui'
import { Globe, Trash2 } from '@lucide/vue'
import { api, type Cert, type Page, type Site } from '../api'
import EmptyState from '../components/EmptyState.vue'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import { certCoversHost } from '../utils/certs'
import { formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const ui = useUiStore()
const latest = useLatest()
const confirmDanger = useConfirmDanger()

const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const inSite = computed(() => scopeId.value !== null && scopeId.value !== 0)
const allRows = ref<Page[]>([])
const sites = ref<Site[]>([])
const certs = ref<Cert[]>([])
const tlsListen = ref('')
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

const form = reactive({ domain: '', dir: '', spa: false, enabled: true, siteId: null as number | null })

const rows = computed(() =>
  inSite.value ? allRows.value.filter((p) => p.siteId === scopeId.value) : allRows.value,
)

function resetForm() {
  editingId.value = null
  Object.assign(form, {
    domain: '', dir: '', spa: false, enabled: true,
    siteId: inSite.value ? scopeId.value : null,
  })
}

function openCreate() {
  resetForm()
  showForm.value = true
}

function openEdit(row: Page) {
  editingId.value = row.id
  Object.assign(form, {
    domain: row.domain,
    dir: row.dir,
    spa: row.spa,
    enabled: row.enabled,
    siteId: row.siteId ?? null,
  })
  showForm.value = true
}

async function load() {
  const id = latest.nextId()
  loading.value = true
  try {
    const [pages, allSites, allCerts, sys] = await Promise.all([
      api.listPages(), api.listSites(), api.listCerts(), api.systemInfo(),
    ])
    if (!latest.isLatest(id)) return
    allRows.value = pages
    sites.value = allSites
    certs.value = allCerts
    tlsListen.value = sys.tlsListen ?? ''
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

/** 按 TLS 监听和证书决定「打开」的协议，不写死 http */
function openHref(row: Page): string {
  const https = !!tlsListen.value && certs.value.some((c) => certCoversHost(c, row.domain))
  return `${https ? 'https' : 'http'}://${row.domain}/`
}

/** Page 优先于同域名站点：保存前明确指出哪个站点将不再回源 */
function conflictingSite(domain: string): Site | null {
  const target = domain.trim().toLowerCase()
  return (
    sites.value.find((s) =>
      !s.system &&
      (s.serverNames ?? []).some((n) => n.trim().toLowerCase().replace(/\.$/, '') === target),
    ) ?? null
  )
}

async function doSave() {
  const payload = { ...form, domain: form.domain.trim(), dir: form.dir.trim() }
  if (editingId.value == null) {
    await api.createPage(payload)
    message.success('已绑定')
  } else {
    await api.updatePage(editingId.value, payload)
    message.success('已更新')
  }
  showForm.value = false
  await load()
}

async function save() {
  if (!ui.canWrite) return
  if (!form.domain.trim()) {
    message.warning('先填域名')
    return
  }
  const hit = conflictingSite(form.domain)
  if (hit) {
    confirmDanger({
      title: '这个域名已有站点',
      objectName: form.domain.trim(),
      intro: `域名「${form.domain.trim()}」同时有站点和页面时，页面优先。`,
      positiveText: '继续绑定',
      impacts: [
        `这个域名会改由页面响应，站点「${hit.name}」不再回源。`,
        '站点本身会留在列表里，但流量不会再交给它的上游。',
      ],
      onConfirm: doSave,
    })
    return
  }
  try {
    await doSave()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function siteName(id: number | null | undefined) {
  if (id == null) return '全局'
  return sites.value.find((s) => s.id === id)?.name ?? `#${id}`
}

function remove(row: Page) {
  confirmDanger({
    title: '解绑页面',
    objectName: row.domain,
    intro: `解绑「${row.domain}」？`,
    positiveText: '解绑',
    impacts: ['目录里的文件会留在 data/files，不会被删除。', '解绑后这个域名不再由页面响应。'],
    onConfirm: async () => {
      await api.deletePage(row.id)
      message.success('已解绑')
      await load()
    },
  })
}

onMounted(load)
watch(scopeId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">页面</h2>
        <div class="page-sub">用这台机器上的文件夹做网站。只响应 GET 和 HEAD，不列目录；封禁和规则先判断。</div>
      </div>
      <n-button type="primary" :disabled="!ui.canWrite" title="只读账号不能修改" @click="openCreate">
        {{ inSite ? '给这个站点绑一个页面' : '绑定域名' }}
      </n-button>
    </div>

    <n-spin :show="loading">
      <EmptyState
        v-if="!rows.length && !loading"
        title="还没有页面。上传一个 index.html，再把它绑到域名上。"
        description="用这台机器上的文件夹做网站；先在「文件」页建目录并上传 index.html。"
        :actions="[
          { label: '上传页面', primary: true, onClick: () => router.push({ name: 'files', query: { upload: '1' } }) },
          { label: '去文件', onClick: () => router.push({ name: 'files' }) },
        ]"
      />

      <div v-else class="pages">
        <div v-for="row in rows" :key="row.id" class="page-row">
          <span class="page-icon"><Globe :size="16" /></span>
          <span class="page-domain mono">{{ row.domain }}</span>
          <span class="page-dir mono">/{{ row.dir || '' }}</span>
          <span class="page-tags">
            <span v-if="row.spa" class="chip">SPA 兜底</span>
            <span class="chip" :class="{ off: !row.enabled }">{{ row.enabled ? '启用' : '停用' }}</span>
            <span class="chip">{{ siteName(row.siteId) }}</span>
            <span v-if="row.ready === false" class="chip warn" title="目录不存在或没有 index.html">
              未就绪
            </span>
          </span>
          <span class="page-meta mono">{{ formatTime(row.updatedAt).slice(5, 16) }}</span>
          <span class="page-ops">
            <n-button size="tiny" quaternary tag="a" :href="openHref(row)" target="_blank" rel="noopener noreferrer">
              打开
            </n-button>
            <n-button size="tiny" quaternary :disabled="!ui.canWrite" title="只读账号不能修改" @click="openEdit(row)">编辑</n-button>
            <n-button v-if="ui.canWrite" size="tiny" quaternary type="error" @click="remove(row)">
              <template #icon><Trash2 :size="13" /></template>
              解绑
            </n-button>
          </span>
        </div>
      </div>
    </n-spin>

    <n-modal v-model:show="showForm" preset="card" class="form-modal" :title="editingId == null ? '绑定域名' : '编辑页面'">
      <n-form label-placement="top" :show-feedback="false">
        <n-form-item label="域名（不含协议、端口与路径）">
          <n-input v-model:value="form.domain" placeholder="docs.example.com" />
        </n-form-item>
        <n-form-item label="目录（相对 data/files；留空 = 根目录）">
          <n-input v-model:value="form.dir" placeholder="site" />
        </n-form-item>
        <n-alert v-if="!form.dir.trim()" type="warning" :bordered="false">
          留空会把 data/files 下所有文件挂出去，包括还没准备好的目录。
        </n-alert>
        <n-form-item label="归属站点（留空 = 全局，只评估全局规则）">
          <n-select
            v-model:value="form.siteId"
            clearable
            placeholder="全局"
            :options="sites.filter((s) => !s.system).map((s) => ({ label: s.name, value: s.id }))"
          />
        </n-form-item>
        <n-form-item label="SPA 兜底（找不到文件时回落到 index.html）">
          <n-switch v-model:value="form.spa" />
        </n-form-item>
        <n-form-item label="启用">
          <n-switch v-model:value="form.enabled" />
        </n-form-item>
      </n-form>
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showForm = false">取消</n-button>
          <n-button type="primary" @click="save">保存</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.pages { display: flex; flex-direction: column; gap: var(--sp-1); }
.page-row {
  display: grid;
  grid-template-columns: 26px minmax(0, 1.2fr) minmax(0, 1fr) auto 100px 130px;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
}
.page-row:hover { border-color: var(--line); background: var(--hover); }
.page-icon { display: grid; place-items: center; color: var(--brand); }
.page-domain { font-size: var(--fs-md); color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.page-dir { font-size: var(--fs-sm); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.page-tags { display: flex; flex-wrap: wrap; gap: var(--sp-1); }
.page-meta { font-size: var(--fs-xs); color: var(--muted); }
.page-ops { display: flex; justify-content: flex-end; gap: var(--sp-1); }
.chip { padding: 0 var(--sp-1); border: 1px solid var(--line); border-radius: var(--r-ctl-sm); font-size: var(--fs-2xs); color: var(--ink-2); }
.chip.off { color: var(--muted); }
.chip.warn { color: var(--warn); border-color: var(--warn); }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 900px) {
  .page-row { grid-template-columns: 26px minmax(0, 1fr); gap: var(--sp-1) var(--sp-2); padding: var(--sp-3); background: var(--field); }
  .page-dir, .page-meta { display: none; }
  .page-tags { grid-column: 2; }
  .page-ops { grid-column: 1 / -1; justify-content: flex-start; padding-top: var(--sp-2); border-top: 1px solid var(--line-soft); }
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
