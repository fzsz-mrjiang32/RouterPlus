<script setup lang="ts">
import { ref } from 'vue';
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
  priority: number;
}
interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  currentEntries: number;
  currentBytes: number;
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
  priority: 0,
});

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ cacheRules: CacheRule[]; cdnStats: CacheStats; cacheEntries: CacheEntry[] }>(
      `query {
        cacheRules { id siteId pathPrefix enabled ttlSeconds queryMode queryAllow priority }
        cdnStats { hits misses evictions currentEntries currentBytes }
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
  draft.value = { id: '', siteId: null, pathPrefix: '/', enabled: true, ttlSeconds: 60, queryMode: 'all', queryAllow: '', priority: 0 };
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

defineExpose({ load });
</script>

<template>
  <div class="cdn-panel">
    <p class="cdn-hint">{{ t('cdn.hint') }}</p>

    <div v-if="stats" class="cdn-stats">
      <div class="stat"><span>{{ t('cdn.hits') }}</span><b class="ok">{{ stats.hits }}</b></div>
      <div class="stat"><span>{{ t('cdn.misses') }}</span><b>{{ stats.misses }}</b></div>
      <div class="stat"><span>{{ t('cdn.evictions') }}</span><b>{{ stats.evictions }}</b></div>
      <div class="stat"><span>{{ t('cdn.entries') }}</span><b>{{ stats.currentEntries }}</b></div>
      <div class="stat"><span>{{ t('cdn.bytes') }}</span><b>{{ fmtBytes(stats.currentBytes) }}</b></div>
      <el-button size="small" :loading="loading" @click="load">{{ t('cdn.refresh') }}</el-button>
    </div>

    <div class="cdn-purge">
      <el-input v-model="purgeUrl" size="small" :placeholder="t('cdn.purgeUrlPlaceholder')" style="max-width: 240px" />
      <el-button size="small" @click="purge('url')">{{ t('cdn.purgeByUrl') }}</el-button>
      <el-input v-model="purgeSite" size="small" :placeholder="t('cdn.purgeSitePlaceholder')" style="max-width: 180px" />
      <el-button size="small" @click="purge('site')">{{ t('cdn.purgeBySite') }}</el-button>
      <el-button size="small" type="danger" plain @click="purge('all')">{{ t('cdn.purgeAll') }}</el-button>
    </div>

    <h3 class="cdn-sub">{{ t('cdn.rulesTitle') }}</h3>
    <div class="cdn-form">
      <el-input v-model="draft.pathPrefix" size="small" :placeholder="t('cdn.pathPrefix')" style="max-width: 160px" />
      <el-input v-model.number="draft.ttlSeconds" size="small" :placeholder="t('cdn.ttl')" type="number" style="max-width: 90px" />
      <el-select v-model="draft.queryMode" size="small" style="width: 120px">
        <el-option value="all" :label="t('cdn.modeAll')" />
        <el-option value="ignore" :label="t('cdn.modeIgnore')" />
        <el-option value="allowlist" :label="t('cdn.modeAllow')" />
      </el-select>
      <el-input v-if="draft.queryMode === 'allowlist'" v-model="draft.queryAllow" size="small" :placeholder="t('cdn.queryAllow')" style="max-width: 160px" />
      <el-input v-model.number="draft.priority" size="small" :placeholder="t('cdn.priority')" type="number" style="max-width: 80px" />
      <el-checkbox v-model="draft.enabled">{{ t('cdn.enabled') }}</el-checkbox>
      <el-button size="small" type="primary" @click="saveRule">{{ draft.id ? t('cdn.update') : t('cdn.add') }}</el-button>
      <el-button v-if="draft.id" size="small" @click="resetDraft">{{ t('cdn.cancel') }}</el-button>
    </div>

    <el-table :data="rules" size="small" v-loading="loading" style="width: 100%">
      <el-table-column prop="pathPrefix" :label="t('cdn.pathPrefix')" min-width="110" />
      <el-table-column :label="t('cdn.queryMode')" width="100">
        <template #default="{ row }">{{ modeText(row.queryMode) }}</template>
      </el-table-column>
      <el-table-column prop="ttlSeconds" :label="t('cdn.ttl')" width="80" />
      <el-table-column prop="priority" :label="t('cdn.priority')" width="70" />
      <el-table-column :label="t('cdn.enabled')" width="70">
        <template #default="{ row }">{{ row.enabled ? t('cdn.yes') : t('cdn.no') }}</template>
      </el-table-column>
      <el-table-column label="" width="120">
        <template #default="{ row }">
          <el-button size="small" link @click="editRule(row)">{{ t('cdn.edit') }}</el-button>
          <el-button size="small" type="danger" link @click="deleteRule(row)">{{ t('cdn.delete') }}</el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="!rules.length && !loading" class="cdn-empty">{{ t('cdn.noRules') }}</p>

    <h3 class="cdn-sub">{{ t('cdn.entriesTitle') }}</h3>
    <el-table :data="entries" size="small" style="width: 100%" max-height="280">
      <el-table-column prop="key" :label="t('cdn.key')" min-width="180" show-overflow-tooltip />
      <el-table-column prop="status" label="Status" width="70" />
      <el-table-column :label="t('cdn.size')" width="80">
        <template #default="{ row }">{{ fmtBytes(row.sizeBytes) }}</template>
      </el-table-column>
      <el-table-column prop="hitCount" :label="t('cdn.hits')" width="70" />
    </el-table>
    <p v-if="!entries.length" class="cdn-empty">{{ t('cdn.noEntries') }}</p>
  </div>
</template>

<style scoped>
.cdn-panel { padding: 4px 0; }
.cdn-hint { color: var(--el-text-color-secondary); font-size: 13px; margin: 0 0 12px; line-height: 1.6; }
.cdn-stats { display: flex; flex-wrap: wrap; gap: 18px; align-items: center; font-size: 13px; margin-bottom: 12px; padding: 10px 12px; background: var(--el-fill-color-light); border-radius: 6px; }
.stat { display: flex; flex-direction: column; gap: 2px; }
.stat b { font-size: 16px; }
.ok { color: var(--el-color-success); }
.cdn-purge { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
.cdn-sub { font-size: 14px; margin: 16px 0 8px; }
.cdn-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
.cdn-empty { color: var(--el-text-color-placeholder); font-size: 13px; text-align: center; padding: 16px 0; }
</style>
