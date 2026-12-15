<script setup lang="ts">
/**
 * WAF 访问控制（F10.20/F10.21）：黑/白名单 CRUD、启停、批量导入、
 * 受保护 IP 只读展示、wafTrustedIps 编辑。
 * 嵌在规则页第三个 Tab（规则 / 规则组 / WAF 访问控制）。
 * 契约：list=whitelist|blacklist，kind=cidr|geo（geo 行=国家名或 国家/地区），
 * method=drop|status403（与 IP 封禁处置方式同口径）。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { NInput, NModal, NSelect, NSwitch } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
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
  region: '',
  /**
   * 国家统一用数组，**新建与编辑都多选**。
   *
   * v1.0.1 修复：历史上编辑态走的是单值 `form.country`，选择器因此被强制单选
   * （`v-if="editingId"` 分支），想给一条已有规则补一个国家只能删了重建。
   * 现在两种状态共用一套多选语义：
   * - 编辑 1 个国家 → 原地更新；
   * - 编辑时改成多个国家 → 第一个国家更新原规则，其余逐个新建；
   * - 新建多个国家 → 逐条落库（沿用 v0.10.3 行为）。
   */
  countries: [] as string[],
  method: 'drop' as RuleMethod,
  note: '',
  enabled: true,
});

const KINDS: RuleKind[] = ['cidr', 'geo'];

/**
 * 地区候选随所选国家联动：取第一个已选国家。
 * 编辑与新建现在都是数组，逻辑收敛成一处，不再区分编辑/新建两条路径。
 */
const regionCountry = computed(() => (form.countries.find((c) => !!c.trim()) ?? '').trim());
const regionOptions = computed(() => regionOptionsFor(regionCountry.value));
/** 多国时地区无意义（一条地区规则只能对应一个国家），禁用避免生成错规则 */
const regionDisabled = computed(() => form.countries.length > 1);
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

/* ---------- Naive UI 下拉选项 ---------- */
const listOptions = computed(() => [
  { label: t('wafAccess.tabBlacklist'), value: 'blacklist' },
  { label: t('wafAccess.tabWhitelist'), value: 'whitelist' },
]);
const kindOptions = computed(() => KINDS.map((k) => ({ label: kindLabel(k), value: k })));
const methodOptions = computed(() => METHODS.map((m) => ({ label: methodLabel(m), value: m })));
const regionSelectOptions = computed(() =>
  regionOptions.value.map((r) => ({ label: `${r.label} · ${r.value}`, value: r.value })),
);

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
    region: rule.region ?? '',
    // 编辑态把已有国家放进数组，选择器即可继续多选（补国家 / 去掉国家都支持）
    countries: rule.country ? [rule.country] : [],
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

/**
 * 构造一条规则的入参。
 * @param country 指定国家（批量落库时逐个传入）；省略则取第一个已选国家
 */
function buildInput(country?: string): WafAccessRuleInput {
  return {
    list: form.list,
    kind: form.kind,
    pattern: form.kind === 'cidr' ? form.pattern.trim() : '',
    country: form.kind === 'geo' ? (country ?? normalizedCountries()[0] ?? '') : '',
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
    // 编辑与新建统一走数组，不再有「编辑态读 form.country」的分支
    const geoValues = normalizedCountries();
    if (geoValues.length === 0) {
      ElMessage.warning(t('wafAccess.countryRequired'));
      return false;
    }
    // 后端 geoKey 以 | 分隔国家与地区，名称含 | 会伪造出可命中别人的键
    if (geoValues.some((v) => v.includes('|')) || form.region.includes('|')) {
      ElMessage.warning(t('wafAccess.geoSeparatorInvalid'));
      return false;
    }
    // 地区可选：后端 geoKey(country,'') 表示「该国任意地区」，不强制填写。
  }
  return true;
}

/**
 * 保存。
 *
 * 三条路径：
 * 1. CIDR：直接新建或更新；
 * 2. GEO 且只选 1 个国家：新建或原地更新；
 * 3. GEO 且选了多个国家：**第一个国家沿用原规则**（编辑态）或新建，其余逐个新建。
 *    这样「给已有规则补一个国家」不会把原规则的国家悄悄改掉，
 *    也不会因为一条重复失败就把其它国家一起丢掉。
 */
async function save(): Promise<void> {
  if (!validateInput()) return;
  saving.value = true;
  try {
    const countries = form.kind === 'geo' ? normalizedCountries() : [];

    if (form.kind !== 'geo' || countries.length <= 1) {
      if (editingId.value) {
        await updateWafAccessRule(editingId.value, buildInput(countries[0]));
      } else {
        await createWafAccessRule(buildInput(countries[0]));
      }
      ElMessage.success(editingId.value ? t('common.saved') : t('wafAccess.created'));
      dialogOpen.value = false;
      await load();
      return;
    }

    // 多国：首个走更新（编辑态）或新建，其余一律新建
    const [first, ...rest] = countries;
    const failed: string[] = [];
    let ok = 0;
    try {
      if (editingId.value) {
        await updateWafAccessRule(editingId.value, buildInput(first));
      } else {
        await createWafAccessRule(buildInput(first));
      }
      ok += 1;
    } catch {
      failed.push(first);
    }
    for (const country of rest) {
      try {
        await createWafAccessRule(buildInput(country));
        ok += 1;
      } catch {
        failed.push(country);
      }
    }
    if (ok > 0) ElMessage.success(t('wafAccess.createdMulti', { n: ok }));
    if (failed.length > 0) ElMessage.warning(t('wafAccess.createFailed', { list: failed.join(', ') }));
    // 有失败就留在弹窗里，让人看见哪些国家没进去，而不是静默关掉
    if (failed.length === 0) dialogOpen.value = false;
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
          <NSwitch
            :value="rule.enabled"
            :loading="busyId === rule.id"
            :disabled="busyId === rule.id"
            @update:value="toggle(rule)"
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
      <NInput v-model:value="trustedIps" class="mono" :placeholder="t('wafAccess.trustedPh')" clearable />
    </div>

    <!-- 新建 / 编辑弹窗 -->
    <NModal
      :show="dialogOpen"
      preset="card"
      :title="editingId ? t('wafAccess.editTitle') : t('wafAccess.createTitle')"
      :style="{ width: 'min(520px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="dialogOpen = $event"
    >
      <div class="form">
        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.kind') }}</div>
            <NSelect v-model:value="form.list" :options="listOptions" />
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.kindType') }}</div>
            <NSelect v-model:value="form.kind" :options="kindOptions" />
          </div>
        </div>

        <div v-if="form.kind === 'cidr'" class="field">
          <div class="label">{{ t('wafAccess.pattern') }}</div>
          <NInput v-model:value="form.pattern" class="mono" placeholder="1.2.3.0/24 或 2001:db8::/32" />
          <div class="hint">{{ t('wafAccess.patternHint') }}</div>
        </div>
        <template v-else>
          <!-- CF 风格国家选择：搜索 / 勾选 / chips / 全选清空；候选值与 IP 归属地同口径。
               v1.0.1：编辑与新建都用多选（原来编辑态被 v-if 分成单选，无法给已有规则补国家）。 -->
          <div class="field">
            <div class="label">
              {{ t('wafAccess.country') }}
              <span v-if="form.countries.length > 1" class="label-badge">
                {{ t('wafAccess.countryCount', { n: form.countries.length }) }}
              </span>
            </div>
            <CountryPicker v-model="form.countries" multiple :placeholder="t('wafAccess.countriesPh')" />
            <div class="hint">
              {{ editingId ? t('wafAccess.countryHintMulti') : t('wafAccess.countriesHint') }}
            </div>
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.region') }}</div>
            <NSelect
              v-model:value="form.region"
              :options="regionSelectOptions"
              filterable
              tag
              clearable
              :disabled="regionDisabled"
              :placeholder="t('wafAccess.regionPh')"
              class="geo-select"
            />
            <div v-if="regionDisabled" class="hint">{{ t('wafAccess.regionMultiHint') }}</div>
            <div v-else class="hint">{{ t('wafAccess.regionHint') }}</div>
          </div>
        </template>

        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.method') }}</div>
            <NSelect v-model:value="form.method" :options="methodOptions" />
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

    <!-- 批量导入弹窗 -->
    <NModal
      :show="importOpen"
      preset="card"
      :title="t('wafAccess.import')"
      :style="{ width: 'min(560px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="importOpen = $event"
    >
      <div class="form">
        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('wafAccess.kind') }}</div>
            <NSelect v-model:value="importList" :options="listOptions" />
          </div>
          <div class="field">
            <div class="label">{{ t('wafAccess.kindType') }}</div>
            <NSelect v-model:value="importKind" :options="kindOptions" />
          </div>
        </div>
        <div class="field">
          <div class="label">{{ t('wafAccess.importText') }}</div>
          <NInput
            v-model:value="importText"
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
    </NModal>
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
  gap: var(--sp-3);
  margin-bottom: 16px;
}
.wa-card {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-4);
  background: var(--surface);
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-panel);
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
  gap: var(--sp-2);
  flex-wrap: wrap;
  min-width: 0;
}
.wa-value {
  font-size: var(--text-sm);
  color: var(--ink);
  max-width: 46vw;
}
.wa-note {
  margin-top: 4px;
  font-size: var(--text-xs);
}
.wa-side {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex: none;
}
.protected-card,
.trusted-card {
  padding: var(--sp-4) var(--sp-4);
  margin-bottom: 12px;
}
.label {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--ink);
}
.chips {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 8px;
}
.chip {
  padding: 3px var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.hint {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
/* 多选国家计数徽标：紧跟在「国家」标签后面，提示这批会生成几条规则 */
.label-badge {
  display: inline-flex;
  align-items: center;
  height: 17px;
  margin-left: 6px;
  padding: 0 var(--sp-2);
  border-radius: 5px;
  background: var(--accent-8);
  color: var(--accent);
  font-size: var(--text-2xs);
  font-weight: 650;
  letter-spacing: 0;
  text-transform: none;
}
.row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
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
  gap: var(--sp-4);
}
.field > .label {
  margin-bottom: 6px;
  display: block;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.import-result {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.skipped {
  max-height: 140px;
  overflow-y: auto;
  font-size: var(--text-xs);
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
