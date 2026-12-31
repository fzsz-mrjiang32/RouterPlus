<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { NButton, NInput, NModal, NSpin, useMessage } from 'naive-ui'
import { Download, File as FileIcon, Folder, Trash2, Upload } from '@lucide/vue'
import { api } from '../api'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import EmptyState from '../components/EmptyState.vue'
import { formatBytes, formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'

interface FileEntry {
  name: string
  path: string
  dir: boolean
  size: number
  modified: number
  symlink: boolean
}

const route = useRoute()
const message = useMessage()
const ui = useUiStore()
const confirmDanger = useConfirmDanger()
const path = ref('')
const entries = ref<FileEntry[]>([])
const loading = ref(false)
const uploading = ref(false)
const uploadProgress = ref('')
const uploadInput = ref<HTMLInputElement | null>(null)
const showMkdir = ref(false)
const newDir = ref('')

const crumbs = computed(() => {
  const parts = path.value.split('/').filter(Boolean)
  return [{ label: '根目录', path: '' }, ...parts.map((p, i) => ({ label: p, path: parts.slice(0, i + 1).join('/') }))]
})

async function load() {
  loading.value = true
  try {
    entries.value = (await api.listFiles(path.value)) as FileEntry[]
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

function openDir(entry: FileEntry) {
  path.value = entry.path
  load()
}

function go(target: string) {
  path.value = target
  load()
}

async function onUpload(event: Event) {
  if (!ui.canWrite) return
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || uploading.value) return
  if (file.size > 10 * 1024 * 1024) {
    message.warning('单个文件不能超过 10 MiB')
    input.value = ''
    return
  }
  uploading.value = true
  uploadProgress.value = `正在上传 ${file.name}（${formatBytes(file.size)}）…`
  try {
    await api.uploadFile(path.value, file)
    message.success('已上传')
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '上传失败')
  } finally {
    uploading.value = false
    uploadProgress.value = ''
    input.value = ''
  }
}

async function mkdir() {
  if (!ui.canWrite || !newDir.value.trim()) return
  try {
    await api.createDir(path.value ? `${path.value}/${newDir.value.trim()}` : newDir.value.trim())
    message.success('目录已创建')
    showMkdir.value = false
    newDir.value = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '创建失败')
  }
}

function remove(entry: FileEntry) {
  confirmDanger({
    title: '删除',
    objectName: entry.name,
    impacts: [
      entry.dir ? '目录必须为空才能删除。' : '文件删除后不能撤销。',
      '已经绑定这个目录的页面会显示「未就绪」。',
    ],
    onConfirm: async () => {
      await api.deleteFile(entry.path)
      message.success('已删除')
      await load()
    },
  })
}

onMounted(() => {
  load()
  if (route.query.upload === '1') uploadInput.value?.click()
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">文件</h2>
        <div class="page-sub">托管在 data/files，单个文件 ≤ 10 MiB；只支持普通文件</div>
      </div>
      <div class="row">
        <n-button size="small" :disabled="!ui.canWrite" title="只读账号不能修改" @click="showMkdir = true">新建目录</n-button>
        <n-button
          size="small"
          type="primary"
          :disabled="!ui.canWrite || uploading"
          :loading="uploading"
          title="只读账号不能修改"
          @click="uploadInput?.click()"
        >
          <template #icon><Upload :size="14" /></template>
          {{ uploading ? '上传中' : '上传文件' }}
        </n-button>
        <input ref="uploadInput" type="file" hidden @change="onUpload" />
      </div>
    </div>

    <div v-if="uploadProgress" class="hint mb-8px">{{ uploadProgress }}</div>

    <div class="crumbs">
      <button v-for="crumb in crumbs" :key="crumb.path" type="button" @click="go(crumb.path)">
        {{ crumb.label }}
      </button>
    </div>

    <n-spin :show="loading">
      <EmptyState
        v-if="!entries.length && !loading"
        title="这个目录是空的"
        description="上传一个 index.html，或在「页面」页把这个目录绑到域名上。"
        :actions="ui.canWrite ? [{ label: '上传文件', primary: true, onClick: () => uploadInput?.click() }] : []"
      />
      <div v-else class="files">
        <div v-for="entry in entries" :key="entry.path" class="file-row">
          <span class="file-icon" :class="{ dir: entry.dir, link: entry.symlink }">
            <Folder v-if="entry.dir" :size="16" />
            <FileIcon v-else :size="16" />
          </span>
          <button v-if="entry.dir" type="button" class="file-name dir" @click="openDir(entry)">
            {{ entry.name }}
          </button>
          <span v-else class="file-name mono">{{ entry.name }}</span>
          <span class="file-meta num">{{ entry.dir ? '—' : formatBytes(entry.size) }}</span>
          <span class="file-meta mono">{{ entry.modified ? formatTime(entry.modified).slice(5, 16) : '—' }}</span>
          <span class="file-ops">
            <n-button
              v-if="!entry.dir && !entry.symlink"
              size="tiny"
              quaternary
              tag="a"
              :href="api.downloadUrl(entry.path)"
              target="_blank"
            >
              <template #icon><Download :size="13" /></template>
              下载
            </n-button>
            <n-button v-if="ui.canWrite" size="tiny" quaternary type="error" @click="remove(entry)">
              <template #icon><Trash2 :size="13" /></template>
              删除
            </n-button>
          </span>
        </div>
      </div>
    </n-spin>

    <n-modal v-model:show="showMkdir" preset="card" title="新建目录" class="form-modal">
      <n-input v-model:value="newDir" placeholder="目录名，例如 assets" @keyup.enter="mkdir" />
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showMkdir = false">取消</n-button>
          <n-button type="primary" @click="mkdir">创建</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.mb-8px { margin-bottom: var(--sp-2); }
.crumbs { display: flex; flex-wrap: wrap; gap: var(--sp-1); margin-bottom: var(--sp-3); }
.crumbs button { border: 0; background: transparent; color: var(--brand); font: inherit; font-size: var(--fs-sm); cursor: pointer; }
.crumbs button + button::before { content: '/'; margin-right: var(--sp-2); color: var(--muted); }
.files { display: flex; flex-direction: column; gap: var(--sp-1); }
.file-row {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr) 90px 110px 140px;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
}
.file-row:hover { border-color: var(--line); background: var(--hover); }
.file-icon { display: grid; place-items: center; color: var(--muted); }
.file-icon.dir { color: var(--brand); }
.file-icon.link { color: var(--warn); }
.file-name {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  border: 0; background: transparent; font: inherit; font-size: var(--fs-md);
  color: var(--ink); text-align: left;
}
.file-name.dir { color: var(--brand); font-weight: 600; cursor: pointer; }
.file-meta { font-size: var(--fs-xs); color: var(--muted); }
.file-ops { display: flex; justify-content: flex-end; gap: var(--sp-1); }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 900px) {
  .file-row { grid-template-columns: 26px minmax(0, 1fr) auto; gap: var(--sp-1) var(--sp-2); padding: var(--sp-3); background: var(--field); }
  .file-meta { display: none; }
  .file-ops { grid-column: 1 / -1; justify-content: flex-start; padding-top: var(--sp-2); border-top: 1px solid var(--line-soft); }
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
