<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { NButton, NForm, NFormItem, NInput, NModal, NSelect, NSpin, NSwitch, useDialog, useMessage } from 'naive-ui'
import { Globe, Trash2 } from '@lucide/vue'
import { api, type Page, type Site } from '../api'
import { formatTime } from '../utils/format'

const message = useMessage()
const dialog = useDialog()
const rows = ref<Page[]>([])
const sites = ref<Site[]>([])
const loading = ref(false)
const showForm = ref(false)
const editingId = ref<number | null>(null)

const form = reactive({ domain: '', dir: '', spa: false, enabled: true, siteId: null as number | null })

function resetForm() {
  editingId.value = null
  Object.assign(form, { domain: '', dir: '', spa: false, enabled: true, siteId: null })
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
  loading.value = true
  try {
    const [pages, allSites] = await Promise.all([api.listPages(), api.listSites()])
    rows.value = pages
    sites.value = allSites
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function save() {
  if (!form.domain.trim()) {
    message.warning('先填域名')
    return
  }
  try {
    if (editingId.value == null) {
      await api.createPage({ ...form })
      message.success('已绑定')
    } else {
      await api.updatePage(editingId.value, { ...form })
      message.success('已更新')
    }
    showForm.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function siteName(id: number | null | undefined) {
  if (id == null) return '全局'
  return sites.value.find((s) => s.id === id)?.name ?? `#${id}`
}

function remove(row: Page) {
  dialog.warning({
    title: '删除 Page',
    content: `确认解绑「${row.domain}」？目录里的文件会留在 data/files，不会被删除。`,
    positiveText: '解绑',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deletePage(row.id)
        message.success('已解绑')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    },
  })
}

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">Pages</h2>
        <div class="page-sub">
          把 data/files 下的一个目录挂到域名上：只服务 GET / HEAD，不列目录；规则与封禁先生效
        </div>
      </div>
      <n-button type="primary" @click="openCreate">绑定域名</n-button>
    </div>

    <n-spin :show="loading">
      <div class="pages">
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
            <n-button
              size="tiny"
              quaternary
              tag="a"
              :href="`http://${row.domain}/`"
              target="_blank"
              rel="noopener noreferrer"
            >
              打开
            </n-button>
            <n-button size="tiny" quaternary @click="openEdit(row)">编辑</n-button>
            <n-button size="tiny" quaternary type="error" @click="remove(row)">
              <template #icon><Trash2 :size="13" /></template>
              解绑
            </n-button>
          </span>
        </div>
        <div v-if="!rows.length && !loading" class="empty">
          还没有 Page。先在「文件」页建目录并上传 index.html，再回来绑定域名。
        </div>
      </div>
    </n-spin>

    <n-modal v-model:show="showForm" preset="card" class="form-modal" :title="editingId == null ? '绑定域名' : '编辑 Page'">
      <n-form label-placement="top">
        <n-form-item label="域名（不含协议、端口与路径）">
          <n-input v-model:value="form.domain" placeholder="docs.example.com" />
        </n-form-item>
        <n-form-item label="目录（相对 data/files；留空 = 根目录）">
          <n-input v-model:value="form.dir" placeholder="site" />
        </n-form-item>
        <n-form-item label="归属站点（留空 = 全局，只评估全局规则）">
          <n-select
            v-model:value="form.siteId"
            clearable
            placeholder="全局"
            :options="sites.map((s) => ({ label: s.name, value: s.id }))"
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
.page-tags { display: flex; gap: var(--sp-1); }
.page-meta { font-size: var(--fs-xs); color: var(--muted); }
.page-ops { display: flex; justify-content: flex-end; gap: var(--sp-1); }
.chip {
  padding: 0 var(--sp-1);
  border: 1px solid var(--line);
  border-radius: var(--r-ctl-sm);
  font-size: var(--fs-2xs);
  color: var(--ink-2);
}
.chip.off { color: var(--muted); }
.chip.warn { color: var(--warn); border-color: var(--warn); }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 900px) {
  .page-row {
    grid-template-columns: 26px minmax(0, 1fr);
    gap: var(--sp-1) var(--sp-2);
    padding: var(--sp-3);
    background: var(--field);
  }
  .page-dir, .page-meta { display: none; }
  .page-tags { grid-column: 2; }
  .page-ops { grid-column: 1 / -1; justify-content: flex-start; padding-top: var(--sp-2); border-top: 1px solid var(--line-soft); }
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
