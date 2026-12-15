<script setup lang="ts">
/**
 * Pages —— 把托管文件夹声明成一个静态站点，并挂到某个路由前缀下。
 *
 * 后端 `PageService` 从 v1.0.0 起就完整（模型 + GraphQL + 代理链路匹配），
 * 但**一直没有前端入口**：接口能用、页面上找不到，等于功能不存在。
 * 这里补上完整的增删改查，并对齐后端的全部约束：
 *
 * - `name`：页面标识，后端限制 `[a-zA-Z0-9_+\-./ ]{1,80}`；
 * - `folderName`：绑定的托管文件夹（文件管理里建的文件夹），后端限制
 *   `[a-zA-Z0-9_\- ]{1,120}`，文件夹不存在时该页面返回 404；
 * - `routePrefix`：入站前缀（如 `/docs`），后端会归一化成「以 / 开头、不以 / 结尾」，
 *   空串表示不参与前缀匹配（不是「根路径兜底」）；
 * - `indexFile`：目录索引文件，默认 index.html；
 * - `enabled`：停用后不参与路由匹配。
 *
 * 前缀冲突是本页最需要防的坑：两个页面用同一个前缀时，`matchRoute` 取「最长前缀」，
 * 同长度时按 `name` 升序取第一个——结果取决于名字，非常难排查。所以保存前在前端
 * 直接拦下重复前缀（排除自己），给出明确提示。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { NInput, NModal, NSelect, NSwitch } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from './LucideIcon.vue';
import PageHeader from './PageHeader.vue';
import { gql, listManagedFolders } from '../api';
import { t } from '../i18n';
import { formatTime } from '../utils/time';
import type { ManagedFolder, Page } from '../types';

const PAGE_FIELDS = 'id name folderName routePrefix hosts indexFile enabled note createdAt updatedAt';

const route = useRoute();

/** 全局搜索定位（v1.0.1）：?focus=<pageId> 滚动并短暂高亮 */
const focusId = ref('');
let focusTimer = 0;

async function focusPage(): Promise<void> {
  const raw = route.query.focus;
  const id = typeof raw === 'string' ? raw : '';
  if (!id) return;
  focusId.value = id;
  await nextTick();
  const el = document.querySelector<HTMLElement>(`[data-page-id="${CSS.escape(id)}"]`);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  window.clearTimeout(focusTimer);
  focusTimer = window.setTimeout(() => {
    focusId.value = '';
  }, 2600);
}

watch(() => route.query.focus, () => void focusPage());

const pages = ref<Page[]>([]);
const folders = ref<ManagedFolder[]>([]);
const loading = ref(false);
const saving = ref(false);
const busyId = ref<string | null>(null);

const dialogOpen = ref(false);
const editingId = ref<string | null>(null);

const form = reactive({
  name: '',
  folderName: '',
  routePrefix: '',
  hosts: '',
  indexFile: 'index.html',
  enabled: true,
  note: '',
});

/** 后端 PageService 的两条名字白名单，前端保持一致，避免「填完才报错」 */
const NAME_RE = /^[a-zA-Z0-9_+\-./ ]{1,80}$/;
const FOLDER_RE = /^[a-zA-Z0-9_\- ]{1,120}$/;

const folderOptions = computed(() => folders.value.map((f) => ({ name: f.name, fileCount: f.fileCount })));
/** NSelect 文件夹选项（filterable + tag 允许创建新目录名） */
const folderSelectOptions = computed(() =>
  folderOptions.value.map((f) => ({ label: `${f.name}（${f.fileCount}）`, value: f.name })),
);

/** 文件夹是否真实存在：绑定不存在的文件夹时页面必然 404，提前提示 */
const folderMissing = computed(
  () => !!form.folderName.trim() && !folderOptions.value.some((f) => f.name === form.folderName.trim()),
);

/** 归一化后的前缀，用于冲突检测与展示 */
function normalizePrefix(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '/') return '';
  return `/${s.replace(/^\/+/, '').replace(/\/+$/, '')}`;
}

const previewPrefix = computed(() => normalizePrefix(form.routePrefix));

/**
 * 前缀冲突：同一前缀被别的页面占用时直接拦下。
 * 允许「前缀 A 是前缀 B 的前段」（/docs 与 /docs/api），后端按最长前缀匹配，语义明确；
 * 只拦完全相同的前缀。
 */
const prefixConflict = computed(() => {
  const p = previewPrefix.value;
  if (!p) return null;
  return pages.value.find((row) => row.id !== editingId.value && normalizePrefix(row.routePrefix) === p) ?? null;
});

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ pages: Page[] }>(`query { pages { ${PAGE_FIELDS} } }`);
    pages.value = data.pages ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

/** 文件夹列表用于下拉：失败不阻塞页面（可以手填文件夹名） */
async function loadFolders(): Promise<void> {
  try {
    folders.value = await listManagedFolders();
  } catch {
    folders.value = [];
  }
}

function openCreate(): void {
  editingId.value = null;
  Object.assign(form, {
    name: '',
    folderName: folderOptions.value[0]?.name ?? '',
    routePrefix: '',
    hosts: '',
    indexFile: 'index.html',
    enabled: true,
    note: '',
  });
  dialogOpen.value = true;
}

function openEdit(row: Page): void {
  editingId.value = row.id;
  Object.assign(form, {
    name: row.name,
    folderName: row.folderName,
    routePrefix: row.routePrefix ?? '',
    hosts: row.hosts ?? '',
    indexFile: row.indexFile || 'index.html',
    enabled: row.enabled,
    note: row.note ?? '',
  });
  dialogOpen.value = true;
}

function validate(): boolean {
  const name = form.name.trim();
  if (!name) {
    ElMessage.warning(t('rp.pages.nameRequired'));
    return false;
  }
  if (!NAME_RE.test(name)) {
    ElMessage.warning(t('rp.pages.nameInvalid'));
    return false;
  }
  const folder = form.folderName.trim();
  if (!folder) {
    ElMessage.warning(t('rp.pages.folderRequired'));
    return false;
  }
  if (!FOLDER_RE.test(folder)) {
    ElMessage.warning(t('rp.pages.folderInvalid'));
    return false;
  }
  if (prefixConflict.value) {
    ElMessage.warning(t('rp.pages.prefixConflict', { name: prefixConflict.value.name }));
    return false;
  }
  // indexFile 必须是相对文件名，不能带路径分隔符（后端会按目录内文件解析）
  const index = form.indexFile.trim() || 'index.html';
  if (index.includes('/') || index.includes('\\') || index.includes('..')) {
    ElMessage.warning(t('rp.pages.indexInvalid'));
    return false;
  }
  return true;
}

async function save(): Promise<void> {
  if (!validate()) return;
  saving.value = true;
  try {
    await gql(
      `mutation($input: PageInput!) { savePage(input: $input) { ${PAGE_FIELDS} } }`,
      {
        input: {
          id: editingId.value ?? undefined,
          name: form.name.trim(),
          folderName: form.folderName.trim(),
          routePrefix: form.routePrefix.trim(),
          hosts: form.hosts.trim(),
          indexFile: form.indexFile.trim() || 'index.html',
          enabled: form.enabled,
          note: form.note.trim() || null,
        },
      },
    );
    ElMessage.success(editingId.value ? t('common.saved') : t('rp.pages.created'));
    dialogOpen.value = false;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function toggle(row: Page): Promise<void> {
  busyId.value = row.id;
  try {
    await gql(
      `mutation($input: PageInput!) { savePage(input: $input) { ${PAGE_FIELDS} } }`,
      {
        input: {
          id: row.id,
          name: row.name,
          folderName: row.folderName,
          routePrefix: row.routePrefix,
          hosts: row.hosts,
          indexFile: row.indexFile,
          enabled: !row.enabled,
          note: row.note,
        },
      },
    );
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

async function remove(row: Page): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t('rp.pages.deleteConfirm', { name: row.name }),
      t('common.delete'),
      { type: 'warning', confirmButtonText: t('common.delete'), cancelButtonText: t('common.cancel') },
    );
  } catch {
    return;
  }
  busyId.value = row.id;
  try {
    await gql(`mutation($id: ID!) { deletePage(id: $id) { ${PAGE_FIELDS} } }`, { id: row.id });
    ElMessage.success(t('rp.pages.deleted'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

/** 页面访问地址：hosts + 前缀（统一 http(s)://host[:port]/path 口径，只作展示） */
function previewUrl(row: Page): string {
  const prefix = normalizePrefix(row.routePrefix);
  const path = prefix ? `${prefix}/` : '/';
  const hosts = String(row.hosts ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!hosts.length) return `*${path}`;
  return hosts.map((h) => `https://${h}${path}`).join(', ');
}

onMounted(async () => {
  await Promise.all([load(), loadFolders()]);
  await focusPage();
});
</script>

<template>
  <div>
    <PageHeader :title="t('rp.pages.title')" :subtitle="t('rp.pages.subtitle')">
      <template #actions>
        <span class="pill pill--warn" :title="t('rp.pages.experimentalHint')">{{ t('common.experimental') }}</span>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" />
          {{ t('common.refresh') }}
        </button>
        <button class="btn btn--primary" @click="openCreate">
          <LucideIcon name="plus" :size="14" />
          {{ t('rp.pages.new') }}
        </button>
      </template>
    </PageHeader>

    <div v-if="pages.length === 0 && !loading" class="card card--tight empty">
      {{ t('rp.pages.empty') }}
    </div>

    <div v-else class="page-list">
      <article
        v-for="row in pages"
        :key="row.id"
        class="page-card"
        :class="{ 'is-off': !row.enabled, 'is-focus': focusId === row.id }"
        :data-page-id="row.id"
      >
        <div class="pc-head">
          <div class="pc-title">
            <LucideIcon name="file" :size="15" />
            <span class="pc-name">{{ row.name }}</span>
            <span v-if="!row.enabled" class="pill">{{ t('rp.pages.disabled') }}</span>
          </div>
          <div class="pc-actions">
            <button class="btn btn--sm" :disabled="busyId === row.id" @click="toggle(row)">
              {{ row.enabled ? t('rp.pages.disable') : t('rp.pages.enable') }}
            </button>
            <button class="btn btn--sm" @click="openEdit(row)">{{ t('common.edit') }}</button>
            <button class="btn btn--sm btn--danger" :disabled="busyId === row.id" @click="remove(row)">
              {{ t('common.delete') }}
            </button>
          </div>
        </div>

        <dl class="pc-meta">
          <div class="pc-field">
            <dt>{{ t('rp.pages.routePrefix') }}</dt>
            <dd class="mono">{{ previewUrl(row) }}</dd>
          </div>
          <div class="pc-field">
            <dt>{{ t('rp.pages.hosts') }}</dt>
            <dd class="mono">{{ row.hosts || '—' }}</dd>
          </div>
          <div class="pc-field">
            <dt>{{ t('rp.pages.folder') }}</dt>
            <dd class="mono">{{ row.folderName }}</dd>
          </div>
          <div class="pc-field">
            <dt>{{ t('rp.pages.indexFile') }}</dt>
            <dd class="mono">{{ row.indexFile }}</dd>
          </div>
          <div class="pc-field">
            <dt>{{ t('rp.pages.updatedAt') }}</dt>
            <dd class="mono muted">{{ formatTime(row.updatedAt) }}</dd>
          </div>
        </dl>

        <p v-if="row.note" class="pc-note">{{ row.note }}</p>
      </article>
    </div>

    <NModal
      :show="dialogOpen"
      preset="card"
      :title="editingId ? t('rp.pages.edit') : t('rp.pages.new')"
      :style="{ width: '520px', maxWidth: '96vw' }"
      :bordered="false"
      @update:show="dialogOpen = $event"
    >
      <div class="form">
        <div class="field">
          <div class="label">{{ t('rp.pages.name') }}</div>
          <NInput v-model:value="form.name" :placeholder="t('rp.pages.namePh')" />
          <div class="hint">{{ t('rp.pages.nameHint') }}</div>
        </div>

        <div class="field">
          <div class="label">{{ t('rp.pages.folder') }}</div>
          <NSelect
            v-model:value="form.folderName"
            :options="folderSelectOptions"
            filterable
            tag
            :placeholder="t('rp.pages.folderPh')"
          />
          <div v-if="folderMissing" class="hint hint--warn">{{ t('rp.pages.folderMissing') }}</div>
          <div v-else class="hint">{{ t('rp.pages.folderHint') }}</div>
        </div>

        <div class="field">
          <div class="label">{{ t('rp.pages.routePrefix') }}</div>
          <NInput v-model:value="form.routePrefix" placeholder="/docs 或 example.com/docs" class="mono" />
          <div v-if="prefixConflict" class="hint hint--warn">
            {{ t('rp.pages.prefixConflict', { name: prefixConflict.name }) }}
          </div>
          <div v-else class="hint">{{ t('rp.pages.routePrefixHint') }}</div>
        </div>

        <div class="field">
          <div class="label">{{ t('rp.pages.hosts') }}</div>
          <NInput v-model:value="form.hosts" placeholder="example.com, *.example.com" class="mono" />
          <div class="hint">{{ t('rp.pages.hostsHint') }}</div>
        </div>

        <div v-if="form.routePrefix || form.hosts" class="field">
          <div class="label">{{ t('rp.pages.fullRoute') }}</div>
          <span class="route-preview mono">{{ previewUrl({ hosts: form.hosts, routePrefix: form.routePrefix } as Page) }}</span>
        </div>

        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('rp.pages.indexFile') }}</div>
            <NInput v-model:value="form.indexFile" placeholder="index.html" class="mono" />
          </div>
          <div class="field">
            <div class="label">{{ t('rules.enabled') }}</div>
            <NSwitch v-model:value="form.enabled" />
          </div>
        </div>

        <div class="field">
          <div class="label">{{ t('rules.note') }}</div>
          <NInput v-model:value="form.note" />
        </div>
      </div>

      <template #footer>
        <button class="btn" @click="dialogOpen = false">{{ t('common.cancel') }}</button>
        <span class="spacer"></span>
        <button class="btn btn--primary" :disabled="saving" @click="save">
          {{ saving ? t('common.loading') : t('common.save') }}
        </button>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.page-list {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.page-card {
  padding: var(--sp-4) var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  background: var(--surface);
  box-shadow: var(--shadow-soft);
}
.page-card.is-off {
  opacity: 0.72;
}
.page-card.is-focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-16);
}
.pc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.pc-title {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
  color: var(--ink);
}
.pc-name {
  font-size: var(--text-md);
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pc-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.pc-meta {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--sp-3) var(--sp-4);
  margin: 12px 0 0;
}
.pc-field dt {
  font-size: var(--text-2xs);
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--muted);
}
.pc-field dd {
  margin: 3px 0 0;
  font-size: var(--text-sm);
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.route-preview {
  display: inline-block;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-xs);
  color: var(--accent);
  word-break: break-all;
}
.pc-note {
  margin: 10px 0 0;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--muted);
}
.form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.field .label {
  margin-bottom: 6px;
}
.hint {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.hint--warn {
  color: var(--warn);
}
.spacer {
  display: inline-block;
  width: 8px;
}
@media (max-width: 720px) {
  .pc-meta {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .grid-2 {
    grid-template-columns: 1fr;
  }
}
</style>
