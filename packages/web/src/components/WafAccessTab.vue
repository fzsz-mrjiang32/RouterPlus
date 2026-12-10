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
import CountryPicker from './CountryPicker.vue';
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
import { regionOptionsFor } from '../utils/geo-options';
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

/**
 * v0.11.4：白名单语义。
 * only=仅允许（名单外一律拦截，默认）；exempt=只豁免（旧行为）。
 * 过去只有豁免语义，配了「只允许中国」德国 IP 照样放行，被当成白名单不生效。
 */
const whitelistMode = ref<'only' | 'exempt'>('only');
const modeSaving = ref(false);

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

/**
 * 地区候选随所选国家联动。
 * 新建时选的是 form.countries（多选），必须用第一个国家取候选——
 * 之前只读 form.country 导致新建弹窗的地区下拉永远为空。
 */
const regionCountry = computed(() =>
  editingId.value ? form.country.trim() : (form.countries.find((c) => !!c.trim()) ?? '').trim(),
);
const regionOptions = computed(() => regionOptionsFor(regionCountry.value));
/** 多国批量时地区无意义（一条地区规则只能对应一个国家），禁用避免生成错规则 */
const regionDisabled = computed(() => !editingId.value && form.countries.length > 1);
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
    const data = await gql<{ config: { wafTrustedIps: string; wafWhitelistMode: string } }>(
      `query { config { wafTrustedIps wafWhitelistMode } }`,
    );
    trustedIps.value = data.config.wafTrustedIps ?? '';
    whitelistMode.value = data.config.wafWhitelistMode === 'exempt' ? 'exempt' : 'only';
  } catch {
    /* 配置读取失败不打断页面 */
  }
}

/** 切换白名单语义：保存后服务端 1.5s 内热生效 */
async function saveWhitelistMode(next: 'only' | 'exempt'): Promise<void> {
  const prev = whitelistMode.value;
  whitelistMode.value = next;
  modeSaving.value = true;
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { wafWhitelistMode } }`,
      { input: { wafWhitelistMode: next } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    whitelistMode.value = prev;
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    modeSaving.value = false;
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
    // 编辑态读 form.country；清掉新建态残留，避免切换弹窗时带上上一次的多选
    countries: [],
    method: rule.method === 'status403' ? 'status403' : 'drop',
    note: rule.note ?? '',
    enabled: rule.enabled !== false,
  });
  dialogOpen.value = true;
}

/** 新建态国家值统一去空白、去空项，避免「看着填了实际存了个空格」 */
function normalizedCountries(): string[] {
  return form.countries.map((c) => c.trim()).filter((c) => c.length > 0);
}

function buildInput(): WafAccessRuleInput {
  return {
    list: form.list,
    kind: form.kind,
    pattern: form.kind === 'cidr' ? form.pattern.trim() : '',
    country:
      form.kind === 'geo'
        ? editingId.value
          ? form.country.trim()
          : (normalizedCountries()[0] ?? '')
        : '',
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
    // 根因修复：editingId 是 ref，脚本里必须读 .value。
    // 之前直接拿 ref 当布尔值恒为 true，新建时去读 form.country（恒空），
    // 于是「选了国家」仍被判成没填，国家策略根本保存不了。
    const hasCountry = editingId.value
      ? !!form.country.trim()
      : normalizedCountries().length > 0;
    if (!hasCountry) {
      ElMessage.warning(t('wafAccess.countryRequired'));
      return false;
    }
    // 后端 geoKey 以 | 分隔国家与地区，名称含 | 会伪造出可命中别人的键
    const geoValues = editingId.value ? [form.country] : normalizedCountries();
    if (geoValues.some((v) => v.includes('|')) || form.region.includes('|')) {
      ElMessage.warning(t('wafAccess.geoSeparatorInvalid'));
      return false;
    }
    // 地区可选：后端 geoKey(country,'') 表示「该国任意地区」，不强制填写。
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
    } else if (form.kind === 'geo' && normalizedCountries().length > 1) {
      // 多选国家 → 逐个落库，失败逐条汇报（不因一条重复就全丢）
      const countries = normalizedCountries();
      const failed: string[] = [];
      let ok = 0;
      for (const country of countries) {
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

    <!-- v0.11.4：白名单语义（仅允许 / 豁免） -->
    <div class="card mode-card">
      <div class="row">
        <span class="label">{{ t('wafAccess.whitelistMode') }}</span>
        <span class="grow"></span>
        <div class="seg seg--mode">
          <button
            type="button"
            :class="{ on: whitelistMode === 'only' }"
            :disabled="modeSaving"
            @click="saveWhitelistMode('only')"
          >
            {{ t('wafAccess.modeOnly') }}
          </button>
          <button
            type="button"
            :class="{ on: whitelistMode === 'exempt' }"
            :disabled="modeSaving"
            @click="saveWhitelistMode('exempt')"
          >
            {{ t('wafAccess.modeExempt') }}
          </button>
        </div>
      </div>
      <p class="hint">{{ whitelistMode === 'only' ? t('wafAccess.modeOnlyHint') : t('wafAccess.modeExemptHint') }}</p>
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
          <!-- CF 风格国家选择：搜索 / 勾选 / chips / 全选清空；候选值与 IP 归属地同口径 -->
          <div class="field">
            <div class="label">{{ t('wafAccess.country') }}</div>
            <CountryPicker
              v-if="editingId"
              v-model="form.country"
              :placeholder="t('wafAccess.countryPh')"
            />
            <CountryPicker
              v-else
              v-model="form.countries"
              multiple
              :placeholder="t('wafAccess.countriesPh')"
            />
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
              :disabled="regionDisabled"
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
            <div v-if="regionDisabled" class="hint">{{ t('wafAccess.regionMultiHint') }}</div>
            <div v-else class="hint">{{ t('wafAccess.regionHint') }}</div>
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
