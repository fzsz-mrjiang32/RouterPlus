<script setup lang="ts">
/**
 * WAF 访问控制（F10.20/F10.21）：黑/白名单 CRUD、启停、批量导入、
 * 受保护 IP 只读展示、wafTrustedIps 编辑。
 * 嵌在规则页第三个 Tab（规则 / 规则组 / WAF 访问控制）。
 * 契约：list=whitelist|blacklist，kind=cidr|geo（geo 行=国家名或 国家/地区），
 * method=drop|status403（与 IP 封禁处置方式同口径）。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import LucideIcon from './LucideIcon.vue';
import PageHeader from './PageHeader.vue';
import {
  createWafAccessRule,
  deleteWafAccessRule,
  fetchWafAccessRules,
  fetchWafProtectedIps,
  gql,
  importWafAccessRules,
  toggleWafAccessRule,
  updateWafAccessRule,
} from '../api';
import { t } from '../i18n';
import { COUNTRY_OPTIONS, regionOptionsFor } from '../utils/geo-options';
import type { WafAccessRule, WafAccessRuleInput } from '../types';

type ListKind = 'whitelist' | 'blacklist';
type RuleKind = 'cidr' | 'geo';
type RuleMethod = 'drop' | 'status403';

const list = ref<ListKind>('blacklist');
const rules = ref<WafAccessRule[]>([]);
const loading = ref(false);
const saving = ref(false);
const busyId = ref<string | null>(null);

/** 受保护 IP（管理端三来源合集，只读） */
const protectedIps = ref<string[]>([]);
const protectedLoading = ref(false);

/** wafTrustedIps（AppConfig，可编辑；与管理端会话 IP 一起豁免 WAF） */
const trustedIps = ref('');
const trustedSaving = ref(false);

const dialogOpen = ref(false);
const editingId = ref<string | null>(null);

const form = reactive({
  list: 'blacklist' as ListKind,
  kind: 'cidr' as RuleKind,
  pattern: '',
  country: '',
  region: '',
  /** v0.10.3：批量添加时一次选多个国家（每个国家落一条规则） */
  countries: [] as string[],
  method: 'drop' as RuleMethod,
  note: '',
  enabled: true,
});

const KINDS: RuleKind[] = ['cidr', 'geo'];

/** 地区候选随所选国家联动；未收录的国家返回空数组，用户可手填 */
const regionOptions = computed(() => regionOptionsFor(form.country.trim()));
const METHODS: RuleMethod[] = ['drop', 'status403'];

const listTabs = computed(() => [
  { id: 'blacklist' as ListKind, label: t('wafAccess.tabBlacklist') },
  { id: 'whitelist' as ListKind, label: t('wafAccess.tabWhitelist') },
]);

function kindLabel(kind: string): string {
  if (kind === 'cidr') return t('wafAccess.kindCidr');
  if (kind === 'geo') return t('wafAccess.kindGeo');
  return kind;
}

function methodLabel(method: string): string {
  return method === 'status403' ? t('traffic.banMethod403') : t('traffic.banMethodDrop');
}

/** 一条规则的命中值文本：cidr→pattern，geo→国家 或 国家/地区 */
function ruleValue(rule: WafAccessRule): string {
  if (rule.kind === 'cidr') return rule.pattern;
  return [rule.country, rule.region].filter(Boolean).join('/') || '—';
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    rules.value = await fetchWafAccessRules(list.value);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

async function loadProtected(): Promise<void> {
  protectedLoading.value = true;
  try {
    protectedIps.value = await fetchWafProtectedIps();
  } catch {
    protectedIps.value = [];
  } finally {
    protectedLoading.value = false;
  }
}

async function loadTrusted(): Promise<void> {
  try {
    const data = await gql<{ config: { wafTrustedIps: string } }>(
      `query { config { wafTrustedIps } }`,
    );
    trustedIps.value = data.config.wafTrustedIps ?? '';
  } catch {
    /* 配置读取失败不打断页面 */
  }
}

async function saveTrusted(): Promise<void> {
  trustedSaving.value = true;
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { wafTrustedIps } }`,
      { input: { wafTrustedIps: trustedIps.value } },
    );
    ElMessage.success(t('common.saved'));
    await loadProtected();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await loadTrusted();
  } finally {
    trustedSaving.value = false;
  }
}

function openCreate(kind: ListKind): void {
  editingId.value = null;
  Object.assign(form, {
    list: kind,
    kind: 'cidr' as RuleKind,
    pattern: '',
    country: '',
    region: '',
    countries: [],
    method: 'drop' as RuleMethod,
    note: '',
    enabled: true,
  });
  dialogOpen.value = true;
}

function openEdit(rule: WafAccessRule): void {
  editingId.value = rule.id;
  Object.assign(form, {
    list: (rule.list as ListKind) ?? 'blacklist',
    kind: (rule.kind as RuleKind) ?? 'cidr',
    pattern: rule.pattern ?? '',
    country: rule.country ?? '',
    region: rule.region ?? '',
    method: rule.method === 'status403' ? 'status403' : 'drop',
    note: rule.note ?? '',
    enabled: rule.enabled !== false,
  });
  dialogOpen.value = true;
}

function buildInput(): WafAccessRuleInput {
  return {
    list: form.list,
    kind: form.kind,
    pattern: form.kind === 'cidr' ? form.pattern.trim() : '',
    country: form.kind === 'geo' ? (editingId.value ? form.country.trim() : (form.countries[0] ?? '')) : '',
    region: form.kind === 'geo' ? form.region.trim() : '',
    method: form.method,
    note: form.note.trim(),
    enabled: form.enabled,
  };
}

function validateInput(): boolean {
  if (form.kind === 'cidr' && !form.pattern.trim()) {
    ElMessage.warning(t('wafAccess.patternRequired'));
    return false;
  }
  if (form.kind === 'geo') {
    const hasCountry = editingId ? !!form.country.trim() : form.countries.length > 0;
    if (!hasCountry) {
      ElMessage.warning(t('wafAccess.countryRequired'));
      return false;
    }
    // v0.10.3：地区改为可选。后端 geoKey('中国','') 本就表示「该国任意地区」，
    // 之前强制填写反而逼用户手填，是错字失效的主要来源。

  }
  return true;
}

async function save(): Promise<void> {
  if (!validateInput()) return;
  saving.value = true;
  try {
    if (editingId.value) {
      await updateWafAccessRule(editingId.value, buildInput());
      ElMessage.success(t('common.saved'));
    } else if (form.kind === 'geo' && form.countries.length > 1) {
      // v0.10.3：多选国家 → 逐个落库，失败逐条汇报（不因一条重复就全丢）
      const failed: string[] = [];
      let ok = 0;
      for (const country of form.countries) {
        try {
          await createWafAccessRule({ ...buildInput(), country, region: form.region.trim() });
          ok += 1;
        } catch {
          failed.push(country);
        }
      }
      if (ok > 0) ElMessage.success(t('wafAccess.createdMulti', { n: ok }));
      if (failed.length > 0) ElMessage.warning(t('wafAccess.createFailed', { list: failed.join(', ') }));
    } else {
      await createWafAccessRule(buildInput());
      ElMessage.success(t('wafAccess.created'));
    }
    dialogOpen.value = false;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function toggle(rule: WafAccessRule): Promise<void> {
  busyId.value = rule.id;
  try {
    await toggleWafAccessRule(rule.id, !rule.enabled);
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

async function remove(rule: WafAccessRule): Promise<void> {
  try {
    await ElMessageBox.confirm(t('wafAccess.deleteConfirm'), t('common.confirm'), { type: 'warning' });
  } catch {
    return;
  }
  busyId.value = rule.id;
  try {
    await deleteWafAccessRule(rule.id);
    ElMessage.success(t('common.deleted'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

/* ---------------------------- 批量导入（每行一条，非法行 skipped） ---------------------------- */
const importOpen = ref(false);
const importList = ref<ListKind>('blacklist');
const importKind = ref<RuleKind>('cidr');
const importText = ref('');
const importing = ref(false);
const importResult = ref<{ imported: number; skipped: string[] } | null>(null);

function openImport(kind: ListKind): void {
  importList.value = kind;
  importKind.value = 'cidr';
  importText.value = '';
  importResult.value = null;
  importOpen.value = true;
}

async function runImport(): Promise<void> {
  const lines = importText.value
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    ElMessage.warning(t('wafAccess.importEmpty'));
    return;
  }
  importing.value = true;
  try {
    const result = await importWafAccessRules(importList.value, importKind.value, lines);
    importResult.value = { imported: result.imported, skipped: result.skipped ?? [] };
    ElMessage.success(t('wafAccess.importDone', { n: result.imported, s: (result.skipped ?? []).length }));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    importing.value = false;
  }
}

onMounted(() => {
  void load();
  void loadProtected();
  void loadTrusted();
});
</script>

<template>
  <div>
    <PageHeader :title="t('wafAccess.title')" :subtitle="t('wafAccess.subtitle')">
      <template #actions>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ t('common.refresh') }}
        </button>
        <button class="btn" @click="openImport(list)">{{ t('wafAccess.import') }}</button>
        <button class="btn btn--primary" @click="openCreate(list)">{{ t('wafAccess.new') }}</button>
      </template>
    </PageHeader>

    <!-- 黑 / 白名单切换 -->
    <div class="seg seg--lists">
      <button
        v-for="tabDef in listTabs"
        :key="tabDef.id"
        :class="{ on: list === tabDef.id }"
        @click="list = tabDef.id; void load()"
      >
        {{ tabDef.label }}
      </button>
    </div>

    <!-- 规则列表 -->
    <div v-if="rules.length === 0 && !loading" class="card card--tight empty">{{ t('wafAccess.empty') }}</div>
    <div class="rule-list">
      <article v-for="rule in rules" :key="rule.id" class="wa-card" :class="{ off: !rule.enabled }">
        <div class="wa-main" @click="openEdit(rule)">
          <div class="wa-head">
            <span class="pill pill--mono">{{ kindLabel(rule.kind) }}</span>
            <span class="mono wa-value ellipsis">{{ ruleValue(rule) }}</span>
            <span class="pill">{{ methodLabel(rule.method) }}</span>
            <span class="pill" :class="rule.enabled ? 'pill--ok' : ''">
              {{ rule.enabled ? t('rules.enabled') : t('rules.disabled') }}
            </span>
          </div>
          <div v-if="rule.note" class="wa-note muted ellipsis">{{ rule.note }}</div>
        </div>
        <div class="wa-side">
          <el-switch
            :model-value="rule.enabled"
            :loading="busyId === rule.id"
            @change="toggle(rule)"
          />
          <button class="btn btn--sm" @click.stop="openEdit(rule)">{{ t('common.edit') }}</button>
          <button class="btn btn--sm btn--danger" :disabled="busyId === rule.id" @click.stop="remove(rule)">
            {{ t('common.delete') }}
          </button>
        </div>
      </article>
    </div>

    <!-- 受保护 IP（只读） -->
    <div class="card protected-card">
      <div class="row">
        <span class="label">{{ t('wafAccess.protectedIps') }}</span>
        <span class="grow"></span>
        <button class="btn btn--sm" :disabled="protectedLoading" @click="loadProtected">
          {{ t('common.refresh') }}
        </button>
      </div>
      <p class="hint">{{ t('wafAccess.protectedHint') }}</p>
      <div class="chips">
        <span v-for="ip in protectedIps" :key="ip" class="chip mono">{{ ip }}</span>
        <span v-if="protectedIps.length === 0 && !protectedLoading" class="muted small">{{ t('common.none') }}</span>
      </div>
    </div>

    <!-- wafTrustedIps 编辑 -->
    <div class="card trusted-card">
      <div class="row">
        <span class="label">{{ t('wafAccess.trustedIps') }}</span>
        <span class="grow"></span>
        <button class="btn btn--sm btn--primary" :disabled="trustedSaving" @click="saveTrusted">
          {{ trustedSaving ? t('common.loading') : t('common.save') }}
        </button>
      </div>
      <p class="hint">{{ t('wafAccess.trustedHint') }}</p>
      <el-input v-model="trustedIps" class="mono" :placeholder="t('wafAccess.trustedPh')" clearable />
    </div>

    <!-- 新建 / 编辑弹窗 -->
    <el-dialog
      v-model="dialogOpen"
      :title="editingId ? t('wafAccess.editTitle') : t('wafAccess.createTitle')"
      width="min(520px, 94vw)"
      align-center
    >
      <div class="form">
        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.kind') }}</div>
            <el-select v-model="form.list">
              <el-option :label="t('wafAccess.tabBlacklist')" value="blacklist" />
              <el-option :label="t('wafAccess.tabWhitelist')" value="whitelist" />
            </el-select>
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.kindType') }}</div>
            <el-select v-model="form.kind">
              <el-option v-for="k in KINDS" :key="k" :label="kindLabel(k)" :value="k" />
            </el-select>
          </div>
        </div>

        <div v-if="form.kind === 'cidr'" class="field">
          <div class="label">{{ t('wafAccess.pattern') }}</div>
          <el-input v-model="form.pattern" class="mono" placeholder="1.2.3.0/24 或 2001:db8::/32" />
          <div class="hint">{{ t('wafAccess.patternHint') }}</div>
        </div>
        <template v-else>
          <!-- v0.10.3：手填 → 可搜索候选下拉（allow-create 保留兜底手填能力）。
               根因：后端 geoKey 是 country|region 全等匹配，手填错一个字规则就静默失效。 -->
          <div class="field">
            <div class="label">{{ t('wafAccess.country') }}</div>
            <!-- 新建：多选（一次落多条规则）；编辑：单选（一条规则对应一个国家） -->
            <el-select
              v-if="editingId"
              v-model="form.country"
              filterable
              allow-create
              default-first-option
              :placeholder="t('wafAccess.countryPh')"
              class="geo-select"
            >
              <el-option
                v-for="c in COUNTRY_OPTIONS"
                :key="c.value"
                :label="`${c.label} · ${c.value}`"
                :value="c.value"
              />
            </el-select>
            <el-select
              v-else
              v-model="form.countries"
              multiple
              filterable
              allow-create
              default-first-option
              collapse-tags
              collapse-tags-tooltip
              :placeholder="t('wafAccess.countriesPh')"
              class="geo-select"
            >
              <el-option
                v-for="c in COUNTRY_OPTIONS"
                :key="c.value"
                :label="`${c.label} · ${c.value}`"
                :value="c.value"
              />
            </el-select>
            <div class="hint">{{ editingId ? t('wafAccess.countryHint') : t('wafAccess.countriesHint') }}</div>
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.region') }}</div>
            <el-select
              v-model="form.region"
              filterable
              allow-create
              clearable
              default-first-option
              :placeholder="t('wafAccess.regionPh')"
              class="geo-select"
            >
              <el-option
                v-for="r in regionOptions"
                :key="r.value"
                :label="`${r.label} · ${r.value}`"
                :value="r.value"
              />
            </el-select>
            <div class="hint">{{ t('wafAccess.regionHint') }}</div>
          </div>
        </template>

        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.method') }}</div>
            <el-select v-model="form.method">
              <el-option v-for="m in METHODS" :key="m" :label="methodLabel(m)" :value="m" />
            </el-select>
          </div>
          <div class="field">
            <div class="label">{{ t('rules.enabled') }}</div>
            <el-switch v-model="form.enabled" />
          </div>
        </div>

        <div class="field">
          <div class="label">{{ t('rules.note') }}</div>
          <el-input v-model="form.note" />
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="dialogOpen = false">{{ t('common.cancel') }}</button>
        <span class="spacer"></span>
        <button class="btn btn--primary" :disabled="saving" @click="save">
          {{ saving ? t('common.loading') : t('common.save') }}
        </button>
      </template>
    </el-dialog>

    <!-- 批量导入弹窗 -->
    <el-dialog v-model="importOpen" :title="t('wafAccess.import')" width="min(560px, 94vw)" align-center>
      <div class="form">
        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.kind') }}</div>
            <el-select v-model="importList">
              <el-option :label="t('wafAccess.tabBlacklist')" value="blacklist" />
              <el-option :label="t('wafAccess.tabWhitelist')" value="whitelist" />
            </el-select>
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.kindType') }}</div>
            <el-select v-model="importKind">
              <el-option v-for="k in KINDS" :key="k" :label="kindLabel(k)" :value="k" />
            </el-select>
          </div>
        </div>
        <div class="field">
          <div class="label">{{ t('wafAccess.importText') }}</div>
          <el-input
            v-model="importText"
            type="textarea"
            :rows="8"
            class="mono"
            :placeholder="importKind === 'cidr' ? t('wafAccess.importPhCidr') : t('wafAccess.importPhGeo')"
          />
          <div class="hint">{{ t('wafAccess.importHint') }}</div>
        </div>
        <div v-if="importResult" class="import-result">
          <span class="pill pill--ok">{{ t('wafAccess.importDone', { n: importResult.imported, s: importResult.skipped.length }) }}</span>
          <div v-if="importResult.skipped.length" class="skipped mono">
            <div v-for="s in importResult.skipped" :key="s" class="muted">{{ s }}</div>
          </div>
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="importOpen = false">{{ t('common.cancel') }}</button>
        <button class="btn btn--primary" :disabled="importing" @click="runImport">
          {{ importing ? t('common.loading') : t('wafAccess.importRun') }}
        </button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.seg--lists {
  display: flex;
  margin-bottom: 14px;
}
.seg--lists > button {
  flex: 0 0 auto;
  min-width: 110px;
}
.rule-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 16px;
}
.wa-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  background: var(--surface);
  border: 1px solid var(--line-soft);
  border-radius: 14px;
  box-shadow: var(--shadow-card);
}
.wa-card.off {
  opacity: 0.62;
}
.wa-main {
  flex: 1;
  min-width: 0;
  cursor: pointer;
}
.wa-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.wa-value {
  font-size: 12.5px;
  color: var(--ink);
  max-width: 46vw;
}
.wa-note {
  margin-top: 4px;
  font-size: 11.5px;
}
.wa-side {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.protected-card,
.trusted-card {
  padding: 14px 16px;
  margin-bottom: 12px;
}
.label {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.chip {
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--field);
  font-size: 11.5px;
  color: var(--ink-2);
}
.hint {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.grow {
  flex: 1;
}
.spacer {
  flex: 1;
}
.form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.field > .label {
  margin-bottom: 6px;
  display: block;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.import-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.skipped {
  max-height: 140px;
  overflow-y: auto;
  font-size: 11px;
}
.spin {
  animation: waf-spin 0.9s linear infinite;
}
@keyframes waf-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 560px) {
  .grid-2 {
    grid-template-columns: 1fr;
  }
  .wa-card {
    flex-wrap: wrap;
  }
  .wa-side {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
