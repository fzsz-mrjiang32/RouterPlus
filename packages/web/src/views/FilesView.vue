<script setup lang="ts">
/**
 * 文件管理（F4.1 / F11.3 / F11.4）：
 * - 列表 / 下载 / 内联预览 / 删除（引用检查提示）；
 * - F11.4：新建文件夹（单层元数据目录）、拖拽上传、批量上传（逐文件反馈）、
 *   上传前列表纵览、重命名（行内）、权限信息查看（抽屉只读）；
 * - F11.3：上传大小上限走 AppConfig.maxUploadBytes（前端先预检 + 后端精确校验），
 *   413 时给出明确文案与「去设置调整大小限制」引导按钮（直达 /settings?section=security）。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { NDrawer, NDrawerContent, NInput, NModal } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import {
  ApiError,
  createManagedFolder,
  deleteManagedFile,
  downloadManagedFile,
  fetchConfig,
  listManagedFiles,
  listManagedFolders,
  renameManagedFile,
  statManagedFile,
  uploadManagedFile,
} from '../api';
import { formatBytes, formatTime } from '../utils/time';
import { t } from '../i18n';
import type { ManagedFile, ManagedFileStat, ManagedFolder } from '../types';

const ACCEPT =
  '.html,.htm,.json,.xml,.css,.js,.mjs,.txt,.csv,.svg,.png,.jpg,.jpeg,.gif,.webp,.ico,.pdf,.woff2,.woff,.ttf,.wasm';

const router = useRouter();

const rows = ref<ManagedFile[]>([]);
const folders = ref<ManagedFolder[]>([]);
const keyword = ref('');
const loading = ref(false);
const busyName = ref('');
const fileInput = ref<HTMLInputElement | null>(null);

/**
 * v0.9.5 位置切换：files = 文件管理；ruleAssets = 规则上传（规则响应资产通道）。
 * 两者磁盘同一存储，仅浏览层区分；上传到「规则上传」位置时落规则资产通道。
 */
const scope = ref<'files' | 'ruleAssets'>('files');

/** F11.3：服务端配置的上传上限（字节）；0 = 尚未取到配置（不做前端预检） */
const maxUploadBytes = ref(0);
const limitMb = computed(() => (maxUploadBytes.value > 0 ? formatBytes(maxUploadBytes.value) : '2 MB'));

/** F11.4：当前所在文件夹（null = 根目录）；单层目录，无嵌套 */
const currentFolder = ref<ManagedFolder | null>(null);

/** 拖拽上传视觉态 */
const dragOver = ref(false);

/** F11.4-④：上传前列表纵览对话框 */
interface PendingItem {
  file: File;
  name: string;
  size: number;
  status: 'pending' | 'uploading' | 'ok' | 'fail';
  error: string;
}
const pendingOpen = ref(false);
const pendingItems = ref<PendingItem[]>([]);
const uploading = ref(false);

/** F11.4-⑥：权限信息抽屉 */
const detailOpen = ref(false);
const detailFile = ref<ManagedFile | null>(null);
const detailStat = ref<ManagedFileStat | null>(null);
const detailLoading = ref(false);

const visibleFolders = computed(() => {
  // 规则上传位置为平铺视图，不显示文件夹
  if (scope.value !== 'files' || currentFolder.value) return [];
  const q = keyword.value.trim().toLowerCase();
  if (!q) return folders.value;
  return folders.value.filter((f) => f.name.toLowerCase().includes(q));
});

const visibleRows = computed(() => {
  // 规则上传位置不看文件夹归属（资产通道始终平铺）
  const folderId = scope.value === 'files' ? (currentFolder.value?.id ?? null) : null;
  const q = keyword.value.trim().toLowerCase();
  return rows.value.filter((row) => {
    if ((row.folderId ?? null) !== folderId) return false;
    if (!q) return true;
    return (
      row.originalName.toLowerCase().includes(q) ||
      row.assetName.toLowerCase().includes(q) ||
      row.contentType.toLowerCase().includes(q)
    );
  });
});

const emptyText = computed(() => {
  if (scope.value === 'ruleAssets') return t('files.emptyRuleAssets');
  return currentFolder.value ? t('files.emptyFolder') : t('files.empty');
});

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [files, dirs] = await Promise.all([listManagedFiles(scope.value), listManagedFolders()]);
    rows.value = files;
    folders.value = dirs;
    // 当前文件夹可能已被（未来功能）删除：回根目录
    if (currentFolder.value && !dirs.some((d) => d.id === currentFolder.value?.id)) {
      currentFolder.value = null;
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

/** 切换位置：回根目录并重新拉取（文件管理 / 规则上传同一存储，仅过滤口径不同） */
function setScope(next: 'files' | 'ruleAssets'): void {
  if (scope.value === next) return;
  scope.value = next;
  currentFolder.value = null;
  void load();
}

async function loadLimit(): Promise<void> {
  try {
    const config = await fetchConfig();
    maxUploadBytes.value = Number(config.maxUploadBytes) > 0 ? Number(config.maxUploadBytes) : 0;
  } catch {
    /* 取不到配置时仅失去前端预检能力，后端仍精确校验 */
  }
}

function enterFolder(folder: ManagedFolder | null): void {
  currentFolder.value = folder;
}

/* ---------------------------- 新建文件夹（F11.4-①） ---------------------------- */

async function createFolder(): Promise<void> {
  let name: string;
  try {
    const result = await ElMessageBox.prompt(t('files.folderPh'), t('files.newFolder'), {
      type: 'info',
      inputPattern: /\S/,
      inputErrorMessage: t('files.folderPh'),
    });
    name = String(result.value ?? '').trim();
  } catch {
    return;
  }
  try {
    const folder = await createManagedFolder(name);
    ElMessage.success(t('files.folderCreated'));
    folders.value = [...folders.value, folder];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/* ---------------------------- 上传（F11.3 限制 / F11.4 拖拽 + 批量 + 纵览） ---------------------------- */

function pickFile(): void {
  fileInput.value?.click();
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(new Error(t('common.failed')));
    reader.readAsDataURL(file);
  });
}

/** 收集待上传文件 → 打开纵览对话框（文件名 / 大小，确认后才开始传） */
function openPending(files: FileList | File[] | null): void {
  const list = Array.from(files ?? []).filter((f) => f.size >= 0);
  if (list.length === 0) return;
  pendingItems.value = list.map((file) => ({
    file,
    name: file.name,
    size: file.size,
    status: 'pending' as const,
    error: '',
  }));
  pendingOpen.value = true;
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = input.files;
  input.value = '';
  openPending(files);
}

function onDrop(event: DragEvent): void {
  dragOver.value = false;
  openPending(event.dataTransfer?.files ?? null);
}

/** F11.3：413 引导——明确文案 +「去设置调整大小限制」直达设置锚点 */
function show413Guide(): void {
  ElMessageBox.confirm(t('files.tooLarge', { mb: limitMb.value }), t('files.tooLargeTitle'), {
    type: 'warning',
    confirmButtonText: t('files.goSettings'),
    cancelButtonText: t('common.close'),
  })
    .then(() => {
      void router.push('/settings?section=security');
    })
    .catch(() => undefined);
}

/** 确认后逐个上传：单个失败不影响其余（逐文件反馈） */
async function confirmUpload(): Promise<void> {
  if (uploading.value) return;
  uploading.value = true;
  let ok = 0;
  let fail = 0;
  let saw413 = false;
  for (const item of pendingItems.value) {
    if (item.status === 'ok') {
      ok += 1;
      continue;
    }
    item.status = 'uploading';
    item.error = '';
    try {
      // 前端预检（后端仍有精确校验）：超限直接本地失败，不发请求
      if (maxUploadBytes.value > 0 && item.file.size > maxUploadBytes.value) {
        throw new ApiError(t('files.tooLarge', { mb: limitMb.value }), 413);
      }
      const base64 = await readAsBase64(item.file);
      // 统一走文件管理上传通道；「规则上传」位置落规则资产通道（scope），磁盘同目录
      await uploadManagedFile(item.name, base64, scope.value === 'files' ? (currentFolder.value?.id ?? null) : null, scope.value);
      item.status = 'ok';
      ok += 1;
    } catch (e) {
      item.status = 'fail';
      item.error = e instanceof Error ? e.message : t('files.uploadFailed');
      fail += 1;
      if (e instanceof ApiError && e.status === 413) saw413 = true;
    }
  }
  uploading.value = false;
  if (fail === 0) {
    ElMessage.success(t('files.uploadDone'));
    pendingOpen.value = false;
    await load();
    return;
  }
  ElMessage.warning(t('files.uploadSummary', { ok, fail }));
  await load();
  if (saw413) show413Guide();
}

function closePending(): void {
  if (uploading.value) return;
  pendingOpen.value = false;
  pendingItems.value = [];
}

/* ---------------------------- 下载 / 预览 / 删除（既有链路） ---------------------------- */

async function download(row: ManagedFile): Promise<void> {
  busyName.value = row.assetName;
  try {
    const blob = await downloadManagedFile(row.assetName);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = row.originalName;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyName.value = '';
  }
}

function previewKindOf(row: ManagedFile): 'image' | 'pdf' | 'text' | 'none' {
  const type = row.contentType.toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.includes('pdf')) return 'pdf';
  if (
    type.startsWith('text/') ||
    type.includes('json') ||
    type.includes('javascript') ||
    type.includes('xml')
  ) {
    return 'text';
  }
  return 'none';
}

const previewOpen = ref(false);
const previewFile = ref<ManagedFile | null>(null);
const previewKind = ref<'image' | 'pdf' | 'text' | 'none'>('none');
const previewUrl = ref('');
const previewText = ref('');

async function preview(row: ManagedFile): Promise<void> {
  const kind = previewKindOf(row);
  if (kind === 'none') {
    ElMessage.warning(t('files.previewFailed'));
    return;
  }
  busyName.value = row.assetName;
  try {
    const blob = await downloadManagedFile(row.assetName, true);
    previewFile.value = row;
    previewKind.value = kind;
    previewUrl.value = URL.createObjectURL(blob);
    previewText.value = kind === 'text' ? await blob.text() : '';
    previewOpen.value = true;
  } catch {
    ElMessage.error(t('files.previewFailed'));
  } finally {
    busyName.value = '';
  }
}

function closePreview(): void {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = '';
  previewText.value = '';
  previewOpen.value = false;
}

async function remove(row: ManagedFile): Promise<void> {
  if (row.referencedBy.length > 0) {
    ElMessage.error(
      t('files.deleteReferenced', { n: row.referencedBy.length, refs: row.referencedBy.join(', ') }),
    );
    return;
  }
  try {
    await ElMessageBox.confirm(t('files.deleteConfirm', { name: row.originalName }), t('files.deleteTitle'), {
      type: 'warning',
    });
  } catch {
    return;
  }
  busyName.value = row.assetName;
  try {
    await deleteManagedFile(row.assetName);
    ElMessage.success(t('files.deleteDone'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyName.value = '';
  }
}

/* ---------------------------- 重命名（F11.4-⑤） ---------------------------- */

async function rename(row: ManagedFile): Promise<void> {
  let name: string;
  try {
    const result = await ElMessageBox.prompt(t('files.renamePrompt'), t('files.renameTitle'), {
      type: 'info',
      inputValue: row.originalName,
      inputPattern: /\S/,
      inputErrorMessage: t('files.renamePrompt'),
    });
    name = String(result.value ?? '').trim();
  } catch {
    return;
  }
  if (name === row.originalName) return;
  busyName.value = row.assetName;
  try {
    await renameManagedFile(row.assetName, name);
    ElMessage.success(t('files.renameDone'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyName.value = '';
  }
}

/* ---------------------------- 权限信息查看（F11.4-⑥） ---------------------------- */

/** 八进制权限位 → rwx 文本（如 644 → rw-r--r--） */
function modeToBits(mode: string): string {
  const map: Record<string, string> = {
    '7': 'rwx',
    '6': 'rw-',
    '5': 'r-x',
    '4': 'r--',
    '3': '-wx',
    '2': '-w-',
    '1': '--x',
    '0': '---',
  };
  return mode
    .split('')
    .map((c) => map[c] ?? '---')
    .join('');
}

async function openDetails(row: ManagedFile): Promise<void> {
  detailFile.value = row;
  detailStat.value = null;
  detailOpen.value = true;
  detailLoading.value = true;
  try {
    detailStat.value = await statManagedFile(row.assetName);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    detailOpen.value = false;
  } finally {
    detailLoading.value = false;
  }
}

onMounted(() => {
  void load();
  void loadLimit();
});
</script>

<template>
  <div>
    <PageHeader :title="t('files.title')" :subtitle="t('files.subtitle')">
      <template #actions>
        <button v-if="scope === 'files'" class="btn" @click="createFolder">
          <LucideIcon name="folder-plus" :size="14" />
          {{ t('files.newFolder') }}
        </button>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ t('common.refresh') }}
        </button>
        <button class="btn btn--primary" @click="pickFile">{{ t('files.upload') }}</button>
      </template>
    </PageHeader>

    <input ref="fileInput" class="hidden-file" type="file" multiple :accept="ACCEPT" @change="onFileChange" />

    <div class="filter-bar">
      <!-- v0.9.5 位置切换：文件管理 / 规则上传（同一存储，浏览层区分） -->
      <div class="scope-seg" role="tablist" :aria-label="t('files.title')">
        <button type="button" :class="{ on: scope === 'files' }" @click="setScope('files')">
          {{ t('files.scopeFiles') }}
        </button>
        <button type="button" :class="{ on: scope === 'ruleAssets' }" @click="setScope('ruleAssets')">
          {{ t('files.scopeRuleAssets') }}
        </button>
      </div>
      <NInput v-model:value="keyword" clearable :placeholder="t('files.filterPlaceholder')" class="search" />
      <span class="pill">{{ t('common.total', { n: visibleRows.length }) }}</span>
    </div>
    <p class="hint">{{ t('files.note', { mb: limitMb }) }} {{ t('files.dropHint') }}</p>
    <p class="hint">{{ t('files.scopeHint') }}</p>

    <!-- 面包屑 + 拖拽上传落区（F11.4-②） -->
    <div
      class="drop-zone"
      :class="{ 'drop-zone--on': dragOver }"
      @dragover.prevent
      @dragenter.prevent="dragOver = true"
      @dragleave="dragOver = false"
      @drop.prevent="onDrop"
    >
      <!-- 面包屑仅文件管理位置；规则上传为平铺视图（资产通道无文件夹） -->
      <div v-if="scope === 'files'" class="folder-bar">
        <button class="crumb" :class="{ on: !currentFolder }" type="button" @click="enterFolder(null)">
          {{ t('files.rootFolder') }}
        </button>
        <template v-if="currentFolder">
          <span class="crumb-sep">/</span>
          <span class="crumb on">{{ currentFolder.name }}</span>
        </template>
      </div>

      <div v-if="visibleFolders.length > 0" class="folder-grid">
        <button v-for="f in visibleFolders" :key="f.id" class="folder-card" type="button" @click="enterFolder(f)">
          <LucideIcon name="folder" :size="18" />
          <span class="folder-name ellipsis">{{ f.name }}</span>
          <span class="folder-count">{{ t('files.folderFiles', { n: f.fileCount }) }}</span>
        </button>
      </div>

      <div v-if="visibleRows.length === 0 && !loading && visibleFolders.length === 0" class="card card--tight empty">
        {{ emptyText }}
      </div>

      <div class="cards">
        <article v-for="row in visibleRows" :key="row.id" class="file-card">
          <div class="file-head">
            <span class="file-name ellipsis" :title="row.originalName">{{ row.originalName }}</span>
            <span class="pill pill--mono mono">{{ row.contentType || t('common.unknown') }}</span>
          </div>
          <div class="file-meta mono">
            <span>{{ t('files.size') }}: {{ formatBytes(row.size) }}</span>
            <span>{{ t('files.uploadedAt') }}: {{ formatTime(row.uploadedAt) }}</span>
          </div>
          <div class="file-ref">
            <span class="ref-label">{{ t('files.referencedBy') }}</span>
            <span v-if="row.referencedBy.length === 0" class="muted">{{ t('files.noRefs') }}</span>
            <span v-else class="ref-value mono" :title="row.referencedBy.join(', ')">
              {{ t('files.references', { n: row.referencedBy.length }) }} · {{ row.referencedBy.join(', ') }}
            </span>
          </div>
          <div class="file-actions">
            <button class="btn btn--sm" @click="openDetails(row)">{{ t('files.details') }}</button>
            <button class="btn btn--sm" :disabled="busyName === row.assetName" @click="rename(row)">
              {{ t('files.rename') }}
            </button>
            <button class="btn btn--sm" :disabled="busyName === row.assetName" @click="preview(row)">
              {{ t('files.preview') }}
            </button>
            <button class="btn btn--sm" :disabled="busyName === row.assetName" @click="download(row)">
              {{ t('files.download') }}
            </button>
            <button class="btn btn--sm btn--danger" :disabled="busyName === row.assetName" @click="remove(row)">
              {{ t('files.delete') }}
            </button>
          </div>
        </article>
      </div>
    </div>

    <!-- 上传前列表纵览（F11.4-④）：文件名 / 大小 / 逐文件状态 -->
    <NModal
      :show="pendingOpen"
      preset="card"
      :title="t('files.pendingTitle', { n: pendingItems.length })"
      :style="{ width: 'min(560px, 94vw)' }"
      :bordered="false"
      :mask-closable="!uploading"
      @update:show="pendingOpen = $event"
    >
      <ul class="pending-list">
        <li v-for="(item, i) in pendingItems" :key="`${item.name}-${i}`" class="pending-item">
          <div class="pending-main">
            <span class="pending-name ellipsis" :title="item.name">{{ item.name }}</span>
            <span class="pending-size mono">{{ formatBytes(item.size) }}</span>
          </div>
          <span
            class="pending-status"
            :class="{
              'st--ok': item.status === 'ok',
              'st--fail': item.status === 'fail',
              'st--run': item.status === 'uploading',
            }"
          >
            {{ t(`files.st${item.status.charAt(0).toUpperCase()}${item.status.slice(1)}`) }}
            <span v-if="item.error" class="pending-error" :title="item.error">{{ item.error }}</span>
          </span>
        </li>
      </ul>
      <template #footer>
        <button class="btn btn--sm" :disabled="uploading" @click="closePending">{{ t('common.cancel') }}</button>
        <button class="btn btn--sm btn--primary" :disabled="uploading" @click="confirmUpload">
          {{ uploading ? t('files.uploading') : t('files.pendingConfirm') }}
        </button>
      </template>
    </NModal>

    <!-- 权限信息抽屉（F11.4-⑥）：所有者 / 权限位 / 大小 / 时间，只读 -->
    <NDrawer v-model:show="detailOpen" :width="'min(420px, 92vw)'" placement="right">
      <NDrawerContent :title="t('files.detailTitle')" closable>
      <div v-if="detailFile" class="detail-body">
        <div class="detail-row">
          <span class="detail-label">{{ t('files.name') }}</span>
          <span class="detail-value" :title="detailFile.originalName">{{ detailFile.originalName }}</span>
        </div>
        <div class="detail-row">
          <span class="detail-label">{{ t('files.type') }}</span>
          <span class="detail-value mono">{{ detailFile.contentType }}</span>
        </div>
        <div class="detail-row">
          <span class="detail-label">{{ t('files.size') }}</span>
          <span class="detail-value mono">{{ formatBytes(detailFile.size) }}</span>
        </div>
        <template v-if="detailStat">
          <div class="detail-row">
            <span class="detail-label">{{ t('files.owner') }}</span>
            <span class="detail-value mono">{{ detailStat.uid }}:{{ detailStat.gid }}</span>
          </div>
          <div class="detail-row">
            <span class="detail-label">{{ t('files.permission') }}</span>
            <span class="detail-value mono">{{ detailStat.mode }}（{{ modeToBits(detailStat.mode) }}）</span>
          </div>
          <div class="detail-row">
            <span class="detail-label">{{ t('files.uploadedAt') }}</span>
            <span class="detail-value mono">{{ formatTime(detailStat.createdAt) }}</span>
          </div>
          <div class="detail-row">
            <span class="detail-label">{{ t('files.modifiedAt') }}</span>
            <span class="detail-value mono">{{ formatTime(detailStat.modifiedAt) }}</span>
          </div>
          <div class="detail-row">
            <span class="detail-label">{{ t('files.accessedAt') }}</span>
            <span class="detail-value mono">{{ formatTime(detailStat.accessedAt) }}</span>
          </div>
        </template>
        <p v-else class="foot-hint">{{ t('common.loading') }}</p>
      </div>
      </NDrawerContent>
    </NDrawer>

    <NModal
      :show="previewOpen"
      preset="card"
      :title="previewFile?.originalName ?? ''"
      :style="{ width: 'min(720px, 94vw)' }"
      :bordered="false"
      @update:show="previewOpen = $event"
    >
      <div v-if="previewKind === 'image'" class="preview-box">
        <img :src="previewUrl" :alt="previewFile?.originalName ?? ''" />
      </div>
      <div v-else-if="previewKind === 'pdf'" class="preview-box preview-box--pdf">
        <embed :src="previewUrl" type="application/pdf" />
      </div>
      <pre v-else class="preview-text">{{ previewText }}</pre>
      <template #footer>
        <button class="btn btn--sm btn--primary" type="button" @click="closePreview">{{ t('common.close') }}</button>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.filter-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-bottom: 8px;
  flex-wrap: wrap;
}
/* 位置切换（文件管理 / 规则上传）：沿用侧栏语言切换的分段按钮观感 */
.scope-seg {
  display: flex;
  flex: none;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  overflow: hidden;
  background: var(--surface);
}
.scope-seg > button {
  appearance: none;
  border: 0;
  background: transparent;
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--muted);
  padding: 0 var(--ctl-pad-x-sm);
  min-height: var(--ctl-h-sm);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.scope-seg > button + button {
  border-left: 1px solid var(--line);
}
.scope-seg > button:hover {
  color: var(--ink);
}
.scope-seg > button.on {
  background: var(--accent-8);
  color: var(--accent);
}
.search {
  max-width: 320px;
  flex: 1;
}
.hint {
  margin: 0 0 12px;
  font-size: var(--text-xs);
  line-height: 1.65;
  color: var(--muted);
}
/* 连续两行提示（容量说明 + 位置说明）属于同一段语义，行间只留半档 */
.hint + .hint {
  margin-top: -6px;
}
/* 拖拽上传落区：dragover 高亮（F11.4-②） */
.drop-zone {
  border: 1px dashed transparent;
  border-radius: var(--radius-panel);
  padding: var(--sp-1);
  transition: border-color 0.15s ease, background 0.15s ease;
}
.drop-zone--on {
  border-color: var(--accent);
  background: var(--accent-8);
}
.folder-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin: 2px 2px 10px;
  font-size: var(--text-sm);
}
.crumb {
  appearance: none;
  border: 0;
  background: transparent;
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--muted);
  padding: 0 var(--ctl-pad-x-sm);
  border-radius: var(--ctl-radius-sm);
  cursor: pointer;
  min-height: var(--ctl-h);
  display: inline-flex;
  align-items: center;
}
.crumb:hover {
  background: var(--field);
  color: var(--ink);
}
.crumb.on {
  color: var(--accent);
  font-weight: 650;
}
.crumb-sep {
  color: var(--muted);
}
.folder-grid {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-3);
  margin-bottom: 12px;
}
.folder-card {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-height: 44px;
  padding: var(--sp-2) var(--sp-4);
  border-radius: var(--ctl-radius);
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  cursor: pointer;
  box-shadow: var(--shadow-soft);
  max-width: 260px;
}
.folder-card:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.folder-name {
  font-size: var(--text-md);
  font-weight: 600;
}
.folder-count {
  font-size: var(--text-xs);
  color: var(--muted);
  flex: none;
}
.cards {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.file-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.file-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
}
.file-name {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--ink);
  min-width: 0;
}
.file-meta {
  display: flex;
  gap: var(--sp-4);
  flex-wrap: wrap;
  margin-top: 6px;
  font-size: var(--text-xs);
  color: var(--muted);
}
.file-ref {
  margin-top: 8px;
  font-size: var(--text-xs);
  word-break: break-all;
}
.ref-label {
  color: var(--muted);
  margin-right: 6px;
}
.ref-value {
  color: var(--warn);
}
.file-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--sp-2);
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
  flex-wrap: wrap;
}
.hidden-file {
  display: none;
}
.empty {
  padding: var(--sp-6);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
/* 上传纵览列表（F11.4-④） */
.pending-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  max-height: 46vh;
  overflow: auto;
}
.pending-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.pending-main {
  display: flex;
  align-items: baseline;
  gap: var(--sp-3);
  min-width: 0;
  flex: 1;
}
.pending-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
  min-width: 0;
}
.pending-size {
  font-size: var(--text-xs);
  color: var(--muted);
  flex: none;
}
.pending-status {
  flex: none;
  font-size: var(--text-xs);
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  max-width: 50%;
}
.st--ok {
  color: var(--ok, var(--accent));
}
.st--fail {
  color: var(--warn);
}
.st--run {
  color: var(--ink-2);
}
.pending-error {
  font-size: var(--text-2xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 详情抽屉（F11.4-⑥） */
.detail-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.detail-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--sp-4);
  padding: var(--sp-3) 0;
  border-bottom: 1px solid var(--line-soft);
}
.detail-label {
  font-size: var(--text-sm);
  color: var(--muted);
  flex: none;
}
.detail-value {
  font-size: var(--text-sm);
  color: var(--ink);
  text-align: right;
  word-break: break-all;
  min-width: 0;
}
.foot-hint {
  font-size: var(--text-xs);
  color: var(--muted);
}
.preview-box {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  min-height: 220px;
  display: grid;
  place-items: center;
  overflow: hidden;
}
.preview-box img {
  max-width: 100%;
  max-height: 55vh;
  object-fit: contain;
}
.preview-box--pdf embed {
  width: 100%;
  height: 55vh;
  border: 0;
}
.preview-text {
  max-height: 55vh;
  overflow: auto;
  margin: 0;
  padding: var(--sp-3);
  border-radius: var(--ctl-radius);
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-all;
}
.spin {
  animation: file-spin 0.9s linear infinite;
}
@keyframes file-spin {
  to {
    transform: rotate(360deg);
  }
}
.muted {
  color: var(--muted);
}
</style>
