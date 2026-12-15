<script setup lang="ts">
import { computed, h, ref } from 'vue';
import { NButton, NCheckbox, NDataTable, NInput, NInputNumber, NSelect } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import { gql } from '../api';
import { t } from '../i18n';

interface CacheRule {
  id: string;
  siteId: string | null;
  pathPrefix: string;
  enabled: boolean;
  ttlSeconds: number;
  queryMode: string;
  queryAllow: string;
  varyMode: string;
  staleSeconds: number;
  priority: number;
}
interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  currentEntries: number;
  currentBytes: number;
  staleHits: number;
}
interface CacheEntry {
  key: string;
  siteId: string | null;
  status: number;
  sizeBytes: number;
  storedAt: number;
  expiresAt: number;
  hitCount: number | null;
}

const rules = ref<CacheRule[]>([]);
const stats = ref<CacheStats | null>(null);
const entries = ref<CacheEntry[]>([]);
const loading = ref(false);
const purgeUrl = ref('');
const purgeSite = ref('');

const draft = ref<CacheRule>({
  id: '',
  siteId: null,
  pathPrefix: '/',
  enabled: true,
  ttlSeconds: 60,
  queryMode: 'all',
  queryAllow: '',
  varyMode: 'strict',
  staleSeconds: 0,
  priority: 0,
});

const queryModeOptions = computed(() => [
  { label: t('cdn.modeAll'), value: 'all' },
  { label: t('cdn.modeIgnore'), value: 'ignore' },
  { label: t('cdn.modeAllow'), value: 'allowlist' },
]);

// v2.0.0-b2 二期：Vary 策略（strict 沿用一期「有 Vary 就不缓存」）
const varyModeOptions = computed(() => [
  { label: t('cdn.varyStrict'), value: 'strict' },
  { label: t('cdn.varyAcceptLanguage'), value: 'accept-language' },
]);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ cacheRules: CacheRule[]; cdnStats: CacheStats; cacheEntries: CacheEntry[] }>(
      `query {
        cacheRules { id siteId pathPrefix enabled ttlSeconds queryMode queryAllow varyMode staleSeconds priority }
        cdnStats { hits misses evictions currentEntries currentBytes staleHits }
        cacheEntries(limit: 100) { key siteId status sizeBytes storedAt expiresAt hitCount }
      }`,
    );
    rules.value = data.cacheRules ?? [];
    stats.value = data.cdnStats ?? null;
    entries.value = data.cacheEntries ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cdn.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function saveRule(): Promise<void> {
  try {
    const { id, ...rest } = draft.value;
    await gql(
      `mutation($input: CacheRuleInput!) { saveCacheRule(input: $input) { id } }`,
      { input: { ...rest, ...(id ? { id } : {}) } },
    );
    ElMessage.success(t('cdn.saved'));
    resetDraft();
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cdn.saveFailed'));
  }
}

function editRule(r: CacheRule): void {
  draft.value = { ...r };
}

function resetDraft(): void {
  draft.value = { id: '', siteId: null, pathPrefix: '/', enabled: true, ttlSeconds: 60, queryMode: 'all', queryAllow: '', varyMode: 'strict', staleSeconds: 0, priority: 0 };
}

async function deleteRule(r: CacheRule): Promise<void> {
  try {
    await ElMessageBox.confirm(t('cdn.deleteConfirm', { p: r.pathPrefix }), t('cdn.deleteTitle'), { type: 'warning' });
    await gql(`mutation($id: ID!) { deleteCacheRule(id: $id) { id } }`, { id: r.id });
    ElMessage.success(t('cdn.deleted'));
    await load();
  } catch {
    /* 取消 */
  }
}

async function purge(kind: 'url' | 'site' | 'all'): Promise<void> {
  if (kind === 'all') {
    try {
      await ElMessageBox.confirm(t('cdn.purgeAllConfirm'), t('cdn.purgeTitle'), { type: 'warning' });
    } catch {
      return;
    }
  }
  const args: Record<string, string> = {};
  if (kind === 'url') {
    if (!purgeUrl.value.trim()) return;
    args.url = purgeUrl.value.trim();
  }
  if (kind === 'site') {
    if (!purgeSite.value.trim()) return;
    args.siteId = purgeSite.value.trim();
  }
  try {
    await gql(`mutation($siteId: String, $url: String) { purgeCache(siteId: $siteId, url: $url) }`, args);
    ElMessage.success(t('cdn.purged'));
    purgeUrl.value = '';
    purgeSite.value = '';
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cdn.purgeFailed'));
  }
}

function modeText(m: string): string {
  return m === 'ignore' ? t('cdn.modeIgnore') : m === 'allowlist' ? t('cdn.modeAllow') : t('cdn.modeAll');
}

function fmtBytes(n: number): string {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

/* ---------- 表格列定义 ---------- */
const ruleColumns = computed<DataTableColumns<CacheRule>>(() => [
  { title: t('cdn.pathPrefix'), key: 'pathPrefix', minWidth: 110 },
  {
    title: t('cdn.queryMode'),
    key: 'queryMode',
    width: 100,
    render: (row) => modeText(row.queryMode),
  },
  { title: t('cdn.ttl'), key: 'ttlSeconds', width: 80 },
  { title: t('cdn.priority'), key: 'priority', width: 70 },
  {
    title: t('cdn.enabled'),
    key: 'enabled',
    width: 70,
    render: (row) => (row.enabled ? t('cdn.yes') : t('cdn.no')),
  },
  {
    title: '',
    key: 'actions',
    width: 120,
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(NButton, { size: 'small', text: true, onClick: () => editRule(row) }, { default: () => t('cdn.edit') }),
        h(
          NButton,
          { size: 'small', text: true, type: 'error', onClick: () => deleteRule(row) },
          { default: () => t('cdn.delete') },
        ),
      ]),
  },
]);

const entryColumns = computed<DataTableColumns<CacheEntry>>(() => [
  { title: t('cdn.key'), key: 'key', minWidth: 180, ellipsis: { tooltip: true } },
  { title: 'Status', key: 'status', width: 70 },
  {
    title: t('cdn.size'),
    key: 'sizeBytes',
    width: 80,
    render: (row) => fmtBytes(row.sizeBytes),
  },
  { title: t('cdn.hits'), key: 'hitCount', width: 70 },
]);

defineExpose({ load });
</script>

<template>
  <div class="cdn-panel">
    <p class="cdn-hint">{{ t('cdn.hint') }}</p>

    <div v-if="stats" class="cdn-stats">
      <div class="stat"><span>{{ t('cdn.hits') }}</span><b class="ok">{{ stats.hits }}</b></div>
      <div class="stat"><span>{{ t('cdn.misses') }}</span><b>{{ stats.misses }}</b></div>
      <div class="stat"><span>{{ t('cdn.evictions') }}</span><b>{{ stats.evictions }}</b></div>
      <div class="stat"><span>{{ t('cdn.staleHits') }}</span><b>{{ stats.staleHits }}</b></div>
      <div class="stat"><span>{{ t('cdn.entries') }}</span><b>{{ stats.currentEntries }}</b></div>
      <div class="stat"><span>{{ t('cdn.bytes') }}</span><b>{{ fmtBytes(stats.currentBytes) }}</b></div>
      <NButton size="small" :loading="loading" @click="load">{{ t('cdn.refresh') }}</NButton>
    </div>

    <div class="cdn-purge">
      <NInput v-model:value="purgeUrl" size="small" :placeholder="t('cdn.purgeUrlPlaceholder')" class="w-240" />
      <NButton size="small" @click="purge('url')">{{ t('cdn.purgeByUrl') }}</NButton>
      <NInput v-model:value="purgeSite" size="small" :placeholder="t('cdn.purgeSitePlaceholder')" class="w-180" />
      <NButton size="small" @click="purge('site')">{{ t('cdn.purgeBySite') }}</NButton>
      <NButton size="small" type="error" ghost @click="purge('all')">{{ t('cdn.purgeAll') }}</NButton>
    </div>

    <h3 class="cdn-sub">{{ t('cdn.rulesTitle') }}</h3>
    <div class="cdn-form">
      <NInput v-model:value="draft.pathPrefix" size="small" :placeholder="t('cdn.pathPrefix')" class="w-160" />
      <NInputNumber v-model:value="draft.ttlSeconds" size="small" :placeholder="t('cdn.ttl')" :min="0" class="w-90" />
      <NSelect v-model:value="draft.queryMode" size="small" :options="queryModeOptions" class="w-120" />
      <NInput
        v-if="draft.queryMode === 'allowlist'"
        v-model:value="draft.queryAllow"
        size="small"
        :placeholder="t('cdn.queryAllow')"
        class="w-160"
      />
      <NSelect v-model:value="draft.varyMode" size="small" :options="varyModeOptions" class="w-120" />
      <NInputNumber
        v-model:value="draft.staleSeconds"
        size="small"
        :placeholder="t('cdn.staleSeconds')"
        :min="0"
        :max="3600"
        class="w-120"
      />
      <NInputNumber v-model:value="draft.priority" size="small" :placeholder="t('cdn.priority')" class="w-80" />
      <NCheckbox v-model:checked="draft.enabled">{{ t('cdn.enabled') }}</NCheckbox>
      <NButton size="small" type="primary" @click="saveRule">{{ draft.id ? t('cdn.update') : t('cdn.add') }}</NButton>
      <NButton v-if="draft.id" size="small" @click="resetDraft">{{ t('cdn.cancel') }}</NButton>
    </div>

    <NDataTable
      :columns="ruleColumns"
      :data="rules"
      :loading="loading"
      :row-key="(row: CacheRule) => row.id"
      :bordered="false"
      size="small"
    />
    <p v-if="!rules.length && !loading" class="cdn-empty">{{ t('cdn.noRules') }}</p>

    <h3 class="cdn-sub">{{ t('cdn.entriesTitle') }}</h3>
    <NDataTable
      :columns="entryColumns"
      :data="entries"
      :row-key="(row: CacheEntry) => row.key"
      :bordered="false"
      size="small"
      :max-height="280"
    />
    <p v-if="!entries.length" class="cdn-empty">{{ t('cdn.noEntries') }}</p>
  </div>
</template>

<style scoped>
.cdn-panel { padding: var(--sp-1) 0; }
.cdn-hint { color: var(--muted); font-size: var(--text-md); margin: 0 0 12px; line-height: 1.6; }
.cdn-stats { display: flex; flex-wrap: wrap; gap: var(--sp-5); align-items: center; font-size: var(--text-md); margin-bottom: 12px; padding: var(--sp-3) var(--sp-3); background: var(--field); border-radius: 6px; }
.stat { display: flex; flex-direction: column; gap: 2px; }
.stat b { font-size: var(--text-lg); }
.ok { color: var(--ok); }
.cdn-purge { display: flex; gap: var(--sp-2); flex-wrap: wrap; margin-bottom: 16px; }
.cdn-sub { font-size: var(--text-md); margin: 16px 0 8px; }
.cdn-form { display: flex; gap: var(--sp-2); flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
.cdn-empty { color: var(--muted); font-size: var(--text-md); text-align: center; padding: var(--sp-4) 0; }
.w-80 { width: 80px; }
.w-90 { width: 90px; }
.w-120 { width: 120px; }
.w-160 { width: 160px; }
.w-180 { width: 180px; }
.w-240 { width: 240px; }
.row-actions { display: flex; gap: var(--sp-2); }
</style>
