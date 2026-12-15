<script setup lang="ts">
/**
 * 策略编辑器（F13）。
 *
 * 目标：把 getUserStrategy 下发的那份 JSON 变成"可读可改可回溯"的东西。
 *
 * 三条数据流：
 *   1. 原稿 sourceRaw —— 从流量抓的 / 粘贴的原始信封，永不改写（重新生成的基底）；
 *   2. 草稿 draft —— 表单与 JSON 两个视图共用的同一份对象，改哪边都同步；
 *   3. 产物 draftText —— 点"生成"后由服务端规范化 + 换变更戳得到，可直接复制/下载。
 *
 * 为什么生成要走服务端：normalizePolicy 会补 networkMode 这类客户端会空指针的缺省值、
 * 去重组件开关、重排桌面图标 order，并且必须换 randomNum（不换设备不会重新应用策略）。
 * 这些规则只放一份，前端不重复实现。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { NAlert, NButton, NDropdown, NInput, NInputNumber, NModal, NRadioButton, NRadioGroup, NSwitch, NTabPane, NTabs } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import CodeEditor from '../components/CodeEditor.vue';
import StrategyField from '../components/strategy/StrategyField.vue';
import DeviceInterfacePanel from '../components/strategy/DeviceInterfacePanel.vue';
import PreferenceCustomPanel from '../components/strategy/PreferenceCustomPanel.vue';
import ComponentSwitchPanel from '../components/strategy/ComponentSwitchPanel.vue';
import ApiEditorPanel from '../components/strategy/ApiEditorPanel.vue';
import {
  ApiError,
  createStrategyTemplate,
  deleteStrategyTemplate,
  fetchStrategyCatalog,
  fetchStrategyTemplates,
  generateStrategy,
  lookupStrategyOwner,
  parseStrategy,
  strategyFromTraffic,
  updateStrategyTemplate,
} from '../api';
import { t } from '../i18n';
import type {
  StrategyCatalog,
  StrategyFieldDef,
  StrategyIssue,
  StrategyLookupResult,
  StrategyParseResult,
  StrategyTemplate,
} from '../types';

const route = useRoute();

const catalog = ref<StrategyCatalog | null>(null);
const templates = ref<StrategyTemplate[]>([]);
const loading = ref(false);
const busy = ref(false);
/** v0.10.0 B3 性能：分组折叠。object[] 大组默认折叠，按需展开，避免首屏挂载上百个字段控件 */
const collapsedGroups = ref<Set<string>>(new Set());
/** v0.10.0 B4：大内容导入/解析进度（0-100，null=无进度条） */
const importProgress = ref<number | null>(null);

function toggleGroup(key: string): void {
  const next = new Set(collapsedGroups.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsedGroups.value = next;
}

function isGroupCollapsed(key: string): boolean {
  return collapsedGroups.value.has(key);
}

/** catalog 到手后，把含 object[] 的大组默认折叠（只初始化一次） */
function initCollapsedGroups(): void {
  if (!catalog.value || collapsedGroups.value.size > 0) return;
  const heavy = new Set<string>();
  for (const g of catalog.value.groups) {
    if (g.fields.some((d) => d.type === 'object[]')) heavy.add(g.key);
  }
  if (catalog.value.misc.some((d) => d.type === 'object[]')) heavy.add('misc');
  collapsedGroups.value = heavy;
}

/** 当前编辑的模板 id（null = 未保存的新草稿） */
const activeId = ref<string | null>(null);
const templateName = ref('');
const templateNote = ref('');

/** 原稿（信封 JSON 文本，作为生成基底） */
const sourceRaw = ref('');
/** 草稿对象（表单双向绑定） */
const draft = reactive<Record<string, unknown>>({});
/** JSON 视图文本 */
const draftText = ref('');
/** 最近一次生成结果 */
const generated = ref('');
const issues = ref<StrategyIssue[]>([]);
const changedPaths = ref<string[]>([]);
const notes = ref<string[]>([]);
const tab = ref<'form' | 'components' | 'interfaces' | 'preference' | 'json' | 'diff'>('form');
/** v0.11.3 全能编辑器：策略 / 其它接口响应 两种模式 */
const editorMode = ref<'strategy' | 'api'>('strategy');

/** v0.11.8.1：UI 简化——顶部「更多」收纳低频入口，底部「导出」收纳保存/复制/下载 */
const topMoreOptions = computed(() => [
  { label: t('common.refresh'), key: 'refresh' },
  { label: t('strategy.paste'), key: 'paste' },
  { label: t('strategy.lookupOwner'), key: 'lookup' },
]);
const exportOptions = computed(() => [
  { label: t('strategy.saveTemplate'), key: 'save', disabled: busy.value },
  { label: t('strategy.copy'), key: 'copy' },
  { label: t('strategy.download'), key: 'download' },
]);

function onTopMore(cmd: string): void {
  if (cmd === 'refresh') void load();
  else if (cmd === 'paste') openPaste();
  else if (cmd === 'lookup') lookupOpen.value = true;
}
function onExport(cmd: string): void {
  if (cmd === 'save') void save();
  else if (cmd === 'copy') void copyResult();
  else if (cmd === 'download') download();
}
/** JSON 视图正在输入时，别让 draft 的 watch 把光标顶回去 */
const editingJson = ref(false);

// ---------- v0.9.8：三块专用编辑器 ----------
const deviceInterfaceText = computed<string>({
  get: () => {
    const rule = draft.strategyDeviceInterface;
    return rule && typeof rule === 'object' ? String((rule as Record<string, unknown>).deviceInterfaceFlagList ?? '') : '';
  },
  set: (v) => {
    const rule = (draft.strategyDeviceInterface ?? {}) as Record<string, unknown>;
    rule.deviceInterfaceFlagList = v;
    draft.strategyDeviceInterface = rule;
  },
});

const preferenceText = computed<string>({
  get: () => {
    const rule = draft.strategySoftwareRule;
    return rule && typeof rule === 'object' ? String((rule as Record<string, unknown>).preferenceCustom ?? '') : '';
  },
  set: (v) => {
    const rule = (draft.strategySoftwareRule ?? {}) as Record<string, unknown>;
    rule.preferenceCustom = v;
    draft.strategySoftwareRule = rule;
  },
});

const componentEntries = computed<Record<string, unknown>[]>({
  get: () =>
    Array.isArray(draft.strategyComponents) ? (draft.strategyComponents as Record<string, unknown>[]) : [],
  set: (v) => {
    draft.strategyComponents = v;
  },
});

// ---------- 反查归属（F12.3） ----------
const lookupOpen = ref(false);
const lookupDeviceId = ref('');
const lookupBusy = ref(false);
const lookupResult = ref<StrategyLookupResult | null>(null);
const ownerHint = ref<StrategyLookupResult['identities'][number] | null>(null);

/** 专用字段不在通用表单里重复渲染，避免同一份数据两个入口互相覆盖 */
function visibleFormFields(groupKey: string, defs: StrategyFieldDef[]): StrategyFieldDef[] {
  void groupKey;
  return defs.filter((d) => d.key !== 'preferenceCustom' && d.key !== 'deviceInterfaceFlagList');
}

/** v0.10.0 G2 动态模块：draft 中不在服务端目录里的顶层键（如「计划」「原因」等自定义字段）。
 *  这些字段服务端 normalizePolicy 会原样保留，这里让它们也能在表单里编辑，不必切到 JSON 视图。 */
interface DynamicKey { key: string; kind: 'string' | 'number' | 'bool' | 'json' }
const DYNAMIC_EXTRA_KEYS = new Set(['preferenceCustom', 'deviceInterfaceFlagList']);
const dynamicKeys = computed<DynamicKey[]>(() => {
  const known = new Set(catalog.value?.topLevelKeys ?? []);
  const out: DynamicKey[] = [];
  for (const [key, v] of Object.entries(draft)) {
    if (known.has(key) || DYNAMIC_EXTRA_KEYS.has(key)) continue;
    let kind: DynamicKey['kind'] = 'string';
    if (typeof v === 'number') kind = 'number';
    else if (typeof v === 'boolean') kind = 'bool';
    else if (v !== null && typeof v === 'object') kind = 'json';
    out.push({ key, kind });
  }
  return out;
});

/** 新增一个动态字段（用户填的键名），落到 draft 顶层 */
const newDynamicKey = ref('');
function addDynamicKey(): void {
  const key = newDynamicKey.value.trim();
  if (!key) return;
  if (key in draft) {
    ElMessage.warning(t('strategy.dynamicExists'));
    return;
  }
  draft[key] = '';
  newDynamicKey.value = '';
}

function removeDynamicKey(key: string): void {
  delete draft[key];
}

/** 对象/数组型动态字段用 JSON 文本编辑 */
function dynamicJsonText(key: string): string {
  const v = draft[key];
  return v == null ? '' : JSON.stringify(v, null, 2);
}
function setDynamicJson(key: string, text: string): void {
  try {
    draft[key] = text.trim() ? JSON.parse(text) : null;
  } catch {
    // 输入未成形时忽略，避免编辑中间态抛错
  }
}

const errorCount = computed(() => issues.value.filter((i) => i.level === 'error').length);
const warnCount = computed(() => issues.value.filter((i) => i.level === 'warn').length);

const strategyName = computed(() => {
  const s = draft.strategy as Record<string, unknown> | undefined;
  return typeof s?.strategyName === 'string' ? s.strategyName : '';
});

/** 把草稿包成客户端认的信封（status/msg/data），JSON 视图显示的就是它 */
function envelopeText(): string {
  return JSON.stringify({ status: 200, msg: null, data: draft }, null, 2);
}

function applyParsed(r: StrategyParseResult): void {
  const policy = JSON.parse(r.policyJson) as Record<string, unknown>;
  for (const key of Object.keys(draft)) delete draft[key];
  Object.assign(draft, policy);
  sourceRaw.value = r.envelopeJson;
  draftText.value = r.envelopeJson;
  generated.value = '';
  issues.value = r.issues;
  changedPaths.value = [];
  notes.value = r.hadEnvelope ? [] : [t('strategy.noteNoEnvelope')];
}

function handleError(e: unknown): void {
  const msg = e instanceof ApiError ? e.message : String(e);
  ElMessage.error(msg);
}

async function loadTemplates(): Promise<void> {
  try {
    const page = await fetchStrategyTemplates(100, 0);
    templates.value = page.items;
  } catch (e) {
    handleError(e);
  }
}

/**
 * v0.10.0 性能优化：目录与模板列表并行拉取（原来串行，两者互不依赖），
 * 目录仅首次加载（缓存）。大字段渲染用分组折叠按需展开，避免首屏一次性挂上百个编辑器。
 */
async function load(): Promise<void> {
  loading.value = true;
  try {
    const catalogTask = catalog.value ? Promise.resolve(null) : fetchStrategyCatalog();
    const [catalogResult] = await Promise.all([catalogTask, loadTemplates()]);
    if (catalogResult) catalog.value = catalogResult;
    initCollapsedGroups();
    const trafficId = typeof route.query.traffic === 'string' ? route.query.traffic : '';
    if (trafficId) await importFromTraffic(trafficId);
  } catch (e) {
    handleError(e);
  } finally {
    loading.value = false;
  }
}

/** 从流量记录导入（流量页跳过来带 ?traffic=<id>） */
async function importFromTraffic(trafficId: string): Promise<void> {
  busy.value = true;
  importProgress.value = 20;
  try {
    const r = await strategyFromTraffic(trafficId);
    importProgress.value = 90;
    applyParsed(r);
    activeId.value = null;
    templateName.value = strategyName.value || t('strategy.untitled');
    importProgress.value = 100;
    ElMessage.success(t('strategy.imported'));
  } catch (e) {
    handleError(e);
  } finally {
    busy.value = false;
    window.setTimeout(() => (importProgress.value = null), 400);
  }
}

async function openImport(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt(t('strategy.importPrompt'), t('strategy.importTraffic'), {
      inputPlaceholder: t('strategy.importPlaceholder'),
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
    });
    const id = String(value ?? '').trim();
    if (id) await importFromTraffic(id);
  } catch {
    /* 取消 */
  }
}

/** 粘贴一段 JSON（信封或裸 data 都行） */
async function openPaste(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt(t('strategy.pastePrompt'), t('strategy.paste'), {
      inputType: 'textarea',
      inputPlaceholder: '{ "status": 200, "data": { ... } }',
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
    });
    const raw = String(value ?? '').trim();
    if (!raw) return;
    busy.value = true;
    importProgress.value = 20;
    const r = await parseStrategy(raw);
    importProgress.value = 90;
    applyParsed(r);
    activeId.value = null;
    templateName.value = strategyName.value || t('strategy.untitled');
    importProgress.value = 100;
    if (!r.ok) ElMessage.warning(t('strategy.parseFailed'));
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') handleError(e);
  } finally {
    busy.value = false;
    window.setTimeout(() => (importProgress.value = null), 400);
  }
}

function newDraft(): void {
  activeId.value = null;
  templateName.value = t('strategy.untitled');
  templateNote.value = '';
  for (const key of Object.keys(draft)) delete draft[key];
  draft.strategy = { strategyId: '', strategyName: '', strategyType: 0 };
  draft.strategySoftwareRule = { networkMode: 1 };
  draft.strategySoftware = [];
  draft.strategyComponents = [];
  draft.randomNum = 0;
  sourceRaw.value = envelopeText();
  draftText.value = envelopeText();
  generated.value = '';
  issues.value = [];
  changedPaths.value = [];
  notes.value = [];
  tab.value = 'form';
}

function openTemplate(row: StrategyTemplate): void {
  busy.value = true;
  try {
    activeId.value = row.id;
    templateName.value = row.name;
    templateNote.value = row.note ?? '';
    sourceRaw.value = row.originalJson;
    const parsed = JSON.parse(row.draftJson) as { data?: Record<string, unknown> };
    const policy = (parsed.data ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(draft)) delete draft[key];
    Object.assign(draft, policy);
    draftText.value = row.draftJson;
    generated.value = '';
    issues.value = [];
    changedPaths.value = [];
    notes.value = [];
  } catch (e) {
    handleError(e);
  } finally {
    busy.value = false;
  }
}

/** 表单改动 → 同步 JSON 视图（JSON 视图正在输入时不抢）。
 *  v0.11.3 性能：深监听 + 全量 stringify 在连续输入时每键都跑一遍（草稿含 208 字段偏好
 *  文本，单次 stringify 数毫秒），叠加上面的重 tab 挂载就是"越.edit 越卡"。这里做 180ms
 *  防抖：停手后才序列化一次；切到 JSON tab 时 forceSyncJsonText 立刻补一次，保证所见即所得。 */
let draftSyncTimer: ReturnType<typeof setTimeout> | null = null;
function syncJsonNow(): void {
  if (editingJson.value) return;
  draftText.value = envelopeText();
}
watch(
  draft,
  () => {
    if (editingJson.value) return;
    if (draftSyncTimer) clearTimeout(draftSyncTimer);
    draftSyncTimer = setTimeout(syncJsonNow, 180);
  },
  { deep: true },
);

/** 切换到 JSON tab 时立即同步一次（不等防抖），保证打开 JSON 页看到的是最新草稿 */
watch(tab, (next) => {
  if (next === 'json') {
    if (draftSyncTimer) {
      clearTimeout(draftSyncTimer);
      draftSyncTimer = null;
    }
    syncJsonNow();
  }
});

/** JSON 视图改动 → 解析回草稿（失焦/停止输入 600ms 后） */
let jsonTimer: ReturnType<typeof setTimeout> | null = null;
function onJsonInput(text: string): void {
  editingJson.value = true;
  draftText.value = text;
  if (jsonTimer) clearTimeout(jsonTimer);
  jsonTimer = setTimeout(async () => {
    try {
      const parsed = JSON.parse(text) as { data?: Record<string, unknown> } & Record<string, unknown>;
      const policy = (parsed.data ?? parsed) as Record<string, unknown>;
      for (const key of Object.keys(draft)) delete draft[key];
      Object.assign(draft, policy);
      issues.value = [];
    } catch (e) {
      issues.value = [{ level: 'error', path: '', message: `JSON 解析失败: ${String(e instanceof Error ? e.message : e)}` }];
    } finally {
      editingJson.value = false;
    }
  }, 600);
}

/** 生成：服务端规范化 + 换 randomNum + 校验 */
async function generate(): Promise<void> {
  if (!sourceRaw.value.trim()) {
    ElMessage.warning(t('strategy.needSource'));
    return;
  }
  busy.value = true;
  try {
    const r = await generateStrategy(sourceRaw.value, JSON.stringify(draft), true);
    generated.value = r.json;
    draftText.value = r.json;
    changedPaths.value = r.changed;
    notes.value = r.notes;
    issues.value = r.issues;
    const policy = JSON.parse(r.policyJson) as Record<string, unknown>;
    editingJson.value = true;
    for (const key of Object.keys(draft)) delete draft[key];
    Object.assign(draft, policy);
    editingJson.value = false;
    tab.value = 'diff';
    ElMessage.success(t('strategy.generated', { n: r.changed.length }));
  } catch (e) {
    handleError(e);
  } finally {
    busy.value = false;
  }
}

async function copyResult(): Promise<void> {
  const text = generated.value || draftText.value;
  try {
    await navigator.clipboard.writeText(text);
    ElMessage.success(t('strategy.copied'));
  } catch {
    ElMessage.warning(t('strategy.copyFailed'));
  }
}

function download(): void {
  const text = generated.value || draftText.value;
  const name = `${strategyName.value || 'strategy'}-${Date.now()}.json`.replace(/[\\/:*?"<>|\s]+/g, '_');
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

async function save(): Promise<void> {
  if (!sourceRaw.value.trim()) {
    ElMessage.warning(t('strategy.needSource'));
    return;
  }
  busy.value = true;
  try {
    if (activeId.value) {
      const row = await updateStrategyTemplate({
        id: activeId.value,
        name: templateName.value,
        draftJson: generated.value || envelopeText(),
        note: templateNote.value,
      });
      const idx = templates.value.findIndex((x) => x.id === row.id);
      if (idx >= 0) templates.value[idx] = row;
      ElMessage.success(t('strategy.saved'));
    } else {
      const row = await createStrategyTemplate({
        name: templateName.value || t('strategy.untitled'),
        raw: sourceRaw.value,
        note: templateNote.value,
        source: 'paste',
      });
      await updateStrategyTemplate({ id: row.id, draftJson: generated.value || envelopeText() });
      activeId.value = row.id;
      await loadTemplates();
      ElMessage.success(t('strategy.saved'));
    }
  } catch (e) {
    handleError(e);
  } finally {
    busy.value = false;
  }
}

async function removeTemplate(row: StrategyTemplate): Promise<void> {
  try {
    await ElMessageBox.confirm(t('strategy.deleteConfirm', { name: row.name }), t('common.delete'), {
      type: 'warning',
      confirmButtonText: t('common.delete'),
      cancelButtonText: t('common.cancel'),
    });
    await deleteStrategyTemplate(row.id);
    if (activeId.value === row.id) newDraft();
    await loadTemplates();
    ElMessage.success(t('common.deleted'));
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') handleError(e);
  }
}

// ---------- 反查归属 ----------

async function runLookup(): Promise<void> {
  const did = lookupDeviceId.value.trim();
  if (!did) {
    ElMessage.warning(t('strategy.lookupNeedDevice'));
    return;
  }
  lookupBusy.value = true;
  lookupResult.value = null;
  try {
    const r = await lookupStrategyOwner(did);
    lookupResult.value = r;
    if (r.ok && r.identities.length) ownerHint.value = r.identities[0];
    if (r.ok) ElMessage.success(t('strategy.lookupOk'));
  } catch (e) {
    handleError(e);
  } finally {
    lookupBusy.value = false;
  }
}

/** 命中后把展示名挂到策略草稿的 dependentName（客户端认的字段），不写入 uid/token */
function attachOwner(): void {
  const identity = ownerHint.value;
  if (!identity) return;
  const s = (draft.strategy ?? {}) as Record<string, unknown>;
  s.dependentName = identity.displayName || identity.name || identity.accountKey;
  draft.strategy = s;
  lookupOpen.value = false;
  ElMessage.success(t('strategy.lookupAttached'));
}

onMounted(load);
</script>

<template>
  <section class="strategy-page">
    <PageHeader :title="t('strategy.title')" :subtitle="t('strategy.subtitle')">
      <template #actions>
        <button class="btn" @click="openImport">
          <LucideIcon name="download" :size="14" />
          {{ t('strategy.importTraffic') }}
        </button>
        <button class="btn" @click="newDraft">
          <LucideIcon name="plus" :size="14" />
          {{ t('strategy.new') }}
        </button>
        <NDropdown trigger="click" :options="topMoreOptions" @select="onTopMore">
          <button class="btn">
            <LucideIcon name="ellipsis" :size="14" />
            {{ t('strategy.moreActions') }}
            <LucideIcon name="chevron-down" :size="13" />
          </button>
        </NDropdown>
      </template>
    </PageHeader>

    <!-- v0.10.0 B4：大内容导入/解析进度反馈。解析为服务端一次性调用，用不确定态进度条 -->
    <div v-if="busy || importProgress !== null" class="import-progress" role="status">
      <div class="import-progress-track">
        <div class="import-progress-bar" :style="{ width: importProgress === null ? '35%' : `${importProgress}%` }" />
      </div>
      <span class="import-progress-text">{{ t('strategy.importing') }}</span>
    </div>

    <div class="strategy-layout">
      <!-- 左：模板库 -->
      <aside class="tpl-pane">
        <div class="tpl-head">
          <span class="tpl-title">{{ t('strategy.templates') }}</span>
          <span class="tpl-count">{{ templates.length }}</span>
        </div>
        <div v-if="templates.length === 0" class="tpl-empty">{{ t('strategy.noTemplates') }}</div>
        <ul class="tpl-list">
          <li
            v-for="row in templates"
            :key="row.id"
            class="tpl-item"
            :class="{ on: row.id === activeId }"
            @click="openTemplate(row)"
          >
            <div class="tpl-name">{{ row.name }}</div>
            <div class="tpl-meta">
              <span class="tpl-src">{{ row.source }}</span>
              <span>{{ new Date(row.updatedAt).toLocaleString() }}</span>
            </div>
            <button class="tpl-del" type="button" :title="t('common.delete')" @click.stop="removeTemplate(row)">
              <LucideIcon name="trash-2" :size="13" />
            </button>
          </li>
        </ul>
      </aside>

      <!-- 右：编辑器 -->
      <div class="editor-pane">
        <!-- v0.11.3 全能编辑器：策略 / 其它接口响应 模式切换 -->
        <div class="mode-switch">
          <NRadioGroup v-model:value="editorMode" size="small">
            <NRadioButton value="strategy">{{ t('strategy.modeStrategy') }}</NRadioButton>
            <NRadioButton value="api">{{ t('strategy.modeApi') }}</NRadioButton>
          </NRadioGroup>
          <span class="mode-hint">{{ editorMode === 'strategy' ? t('strategy.modeStrategyHint') : t('strategy.modeApiHint') }}</span>
        </div>

        <ApiEditorPanel v-if="editorMode === 'api'" />

        <template v-if="editorMode === 'strategy'">
        <div class="editor-head">
          <NInput v-model:value="templateName" size="small" class="name-input" :placeholder="t('strategy.namePlaceholder')" />
          <span v-if="strategyName" class="editor-strategy">{{ strategyName }}</span>
          <div class="editor-badges">
            <span v-if="errorCount" class="badge badge--err">{{ t('strategy.errCount', { n: errorCount }) }}</span>
            <span v-if="warnCount" class="badge badge--warn">{{ t('strategy.warnCount', { n: warnCount }) }}</span>
            <span v-if="changedPaths.length" class="badge badge--ok">{{ t('strategy.changedCount', { n: changedPaths.length }) }}</span>
            <span v-if="ownerHint" class="badge badge--owner" :title="ownerHint.accountKey">
              {{ ownerHint.displayName || ownerHint.name || ownerHint.accountKey }}
            </span>
          </div>
        </div>

        <NTabs v-model:value="tab" type="line" class="editor-tabs">
          <!-- v0.11.3 性能：所有重 tab 懒挂载。
               Naive UI tabs 默认会把 6 个 pane 一次全挂上，其中 preference 是 208 字段表单、
               interfaces 是 72 项开关、json 会初始化 Monaco——首屏一次性构造上千个控件
               正是"打开就卡住"的根因。lazy 让它们只在首次激活时才挂载。 -->
          <!-- 表单 -->
          <NTabPane :tab="t('strategy.tabForm')" name="form" display-directive="show:lazy">
            <div class="form-scroll">
              <template v-if="catalog">
                <p class="form-tip">{{ t('strategy.specialTabsTip') }}</p>
                <div v-for="group in catalog.groups" :key="group.key" class="form-group">
                  <div
                    class="form-group-head form-group-head--toggle"
                    :class="{ 'is-collapsed': isGroupCollapsed(group.key) }"
                    @click="toggleGroup(group.key)"
                  >
                    <span class="group-caret">{{ isGroupCollapsed(group.key) ? '▸' : '▾' }}</span>
                    <span class="form-group-title">{{ group.label }}</span>
                    <span class="form-group-hint">{{ group.hint }}</span>
                    <span class="group-count">{{ visibleFormFields(group.key, group.fields).length }}</span>
                  </div>
                  <template v-if="!isGroupCollapsed(group.key)">
                    <StrategyField
                      v-for="def in visibleFormFields(group.key, group.fields)"
                      :key="def.key"
                      :def="def"
                      :target="draft"
                      :depth="0"
                    />
                  </template>
                </div>
                <div class="form-group">
                  <div
                    class="form-group-head form-group-head--toggle"
                    :class="{ 'is-collapsed': isGroupCollapsed('misc') }"
                    @click="toggleGroup('misc')"
                  >
                    <span class="group-caret">{{ isGroupCollapsed('misc') ? '▸' : '▾' }}</span>
                    <span class="form-group-title">{{ t('strategy.miscGroup') }}</span>
                    <span class="form-group-hint">{{ t('strategy.miscHint') }}</span>
                    <span class="group-count">{{ visibleFormFields('misc', catalog.misc).length }}</span>
                  </div>
                  <template v-if="!isGroupCollapsed('misc')">
                    <StrategyField
                      v-for="def in visibleFormFields('misc', catalog.misc)"
                      :key="def.key"
                      :def="def"
                      :target="draft"
                      :depth="0"
                    />
                  </template>
                </div>

                <!-- v0.10.0 G2 动态模块：目录外的自定义顶层字段（如「计划」「原因」） -->
                <div class="form-group dynamic-group">
                  <div class="form-group-head">
                    <span class="form-group-title">{{ t('strategy.dynamicTitle') }}</span>
                    <span class="form-group-hint">{{ t('strategy.dynamicHint') }}</span>
                  </div>
                  <div v-if="dynamicKeys.length === 0" class="dynamic-empty">{{ t('strategy.dynamicEmpty') }}</div>
                  <div v-for="dk in dynamicKeys" :key="dk.key" class="dynamic-row">
                    <label class="dynamic-key mono" :title="dk.key">{{ dk.key }}</label>
                    <NInput
                      v-if="dk.kind === 'string'"
                      v-model:value="draft[dk.key] as string"
                      size="small"
                      class="sf-input"
                    />
                    <NInputNumber
                      v-else-if="dk.kind === 'number'"
                      v-model:value="draft[dk.key] as number"
                      size="small"
                      :show-button="false"
                      class="sf-input sf-input--num"
                    />
                    <NSwitch v-else-if="dk.kind === 'bool'" v-model:value="draft[dk.key] as boolean" />
                    <NInput
                      v-else
                      :value="dynamicJsonText(dk.key)"
                      @update:value="setDynamicJson(dk.key, $event)"
                      type="textarea"
                      :rows="3"
                      size="small"
                      class="sf-input mono"
                    />
                    <button class="btn btn--sm btn--danger" @click="removeDynamicKey(dk.key)">{{ t('common.delete') }}</button>
                  </div>
                  <div class="dynamic-add">
                    <NInput v-model:value="newDynamicKey" size="small" :placeholder="t('strategy.dynamicKeyPh')" @keyup.enter="addDynamicKey" />
                    <button class="btn btn--sm" :disabled="!newDynamicKey.trim()" @click="addDynamicKey">{{ t('strategy.addItem') }}</button>
                  </div>
                </div>
              </template>
              <div v-else class="form-loading">{{ t('common.loading') }}</div>
            </div>
          </NTabPane>

          <!-- 组件开关：三态 -->
          <NTabPane :tab="t('strategy.tabComponents')" name="components" display-directive="show:lazy">
            <div class="comp-scroll">
              <ComponentSwitchPanel :catalog="catalog" v-model="componentEntries" />
            </div>
          </NTabPane>

          <!-- 设备接口白名单（72 项） -->
          <NTabPane :tab="t('strategy.tabInterfaces')" name="interfaces" display-directive="show:lazy">
            <div class="comp-scroll">
              <DeviceInterfacePanel :catalog="catalog?.deviceInterface ?? null" v-model="deviceInterfaceText" />
            </div>
          </NTabPane>

          <!-- preferenceCustom（208 字段） -->
          <NTabPane :tab="t('strategy.tabPreference')" name="preference" display-directive="show:lazy">
            <div class="comp-scroll">
              <PreferenceCustomPanel :catalog="catalog?.preference ?? null" v-model="preferenceText" />
            </div>
          </NTabPane>

          <!-- JSON -->
          <NTabPane :tab="t('strategy.tabJson')" name="json" display-directive="show:lazy">
            <div class="json-scroll">
              <CodeEditor
                :model-value="draftText"
                language="json"
                :min-height="420"
                :max-height="640"
                @update:model-value="onJsonInput"
              />
            </div>
          </NTabPane>

          <!-- 差异 -->
          <NTabPane :tab="t('strategy.tabDiff')" name="diff" display-directive="show:lazy">
            <div class="diff-scroll">
              <div v-if="notes.length" class="diff-notes">
                <div v-for="(n, i) in notes" :key="i" class="diff-note">{{ n }}</div>
              </div>
              <div v-if="changedPaths.length === 0" class="diff-empty">{{ t('strategy.noChanges') }}</div>
              <ul v-else class="diff-list">
                <li v-for="p in changedPaths" :key="p" class="diff-row">{{ p }}</li>
              </ul>
            </div>
          </NTabPane>
        </NTabs>

        <!-- 问题面板 -->
        <div v-if="issues.length" class="issue-panel">
          <div class="issue-head">{{ t('strategy.issues', { n: issues.length }) }}</div>
          <ul class="issue-list">
            <li v-for="(i, idx) in issues.slice(0, 30)" :key="idx" class="issue-row" :class="`issue-row--${i.level}`">
              <span class="issue-level">{{ i.level === 'error' ? 'ERR' : 'WARN' }}</span>
              <span class="issue-path">{{ i.path || '-' }}</span>
              <span class="issue-msg">{{ i.message }}</span>
            </li>
          </ul>
        </div>

        <footer class="editor-foot">
          <button class="btn btn--primary" :disabled="busy" @click="generate">
            <LucideIcon name="refresh-cw" :size="14" />
            {{ t('strategy.generate') }}
          </button>
          <NDropdown trigger="click" :options="exportOptions" @select="onExport">
            <button class="btn">
              <LucideIcon name="download" :size="14" />
              {{ t('strategy.exportActions') }}
              <LucideIcon name="chevron-down" :size="13" />
            </button>
          </NDropdown>
        </footer>
        </template>
      </div>
    </div>

    <!-- 反查归属（F12.3）：只输入设备号，端点由服务端配置决定 -->
    <NModal
      :show="lookupOpen"
      preset="card"
      :title="t('strategy.lookupOwner')"
      :style="{ width: '520px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="lookupOpen = $event"
    >
      <p class="lookup-tip">{{ t('strategy.lookupTip') }}</p>
      <NInput
        v-model:value="lookupDeviceId"
        size="small"
        :placeholder="t('strategy.lookupPlaceholder')"
        clearable
        @keyup.enter="runLookup"
      />
      <div v-if="lookupResult" class="lookup-result">
        <NAlert v-if="!lookupResult.ok" type="warning" :bordered="false">
          {{ lookupResult.message || t('strategy.lookupFailed') }}
        </NAlert>
        <template v-else>
          <div v-for="u in lookupResult.identities" :key="u.accountKey" class="lookup-row">
            <div class="lookup-name">{{ u.displayName || u.name || u.accountKey }}</div>
            <div class="lookup-meta">
              <span>uid: {{ u.accountKey }}</span>
              <span v-if="u.organName">{{ u.organName }}</span>
              <span v-if="lookupResult.cached">{{ t('strategy.lookupCached') }}</span>
            </div>
          </div>
        </template>
      </div>
      <template #footer>
        <NButton size="small" @click="lookupOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton size="small" type="primary" :loading="lookupBusy" @click="runLookup">
          {{ t('strategy.lookup') }}
        </NButton>
        <NButton size="small" :disabled="!ownerHint" @click="attachOwner">{{ t('strategy.lookupAttach') }}</NButton>
      </template>
    </NModal>
  </section>
</template>

<style scoped>
.strategy-page {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
  min-height: 0;
}
.mode-switch {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-bottom: 12px;
  padding: var(--sp-2) var(--sp-3);
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
}
.mode-hint {
  font-size: var(--text-xs);
  color: var(--text-3);
}
.strategy-layout {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr);
  gap: var(--sp-4);
  min-height: 0;
  align-items: start;
}
.tpl-pane {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--card);
  padding: var(--sp-3);
  max-height: calc(100vh - 220px);
  overflow: auto;
}
.tpl-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: 8px;
}
.tpl-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-1);
}
.tpl-count {
  font-size: var(--text-xs);
  color: var(--text-3);
  background: var(--hover-bg);
  border-radius: 999px;
  padding: 0 var(--sp-2);
}
.tpl-empty {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-3) var(--sp-1);
  line-height: 1.6;
}
.tpl-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}
.tpl-item {
  position: relative;
  border: 1px solid transparent;
  border-radius: var(--ctl-radius-sm);
  padding: var(--sp-2) var(--sp-6) var(--sp-2) var(--sp-2);
  cursor: pointer;
  transition: background 0.16s ease, border-color 0.16s ease;
}
.tpl-item:hover {
  background: var(--hover-bg);
  border-color: var(--hover-line);
}
.tpl-item.on {
  background: var(--hover-bg);
  border-color: var(--hover-line-strong);
}
.tpl-name {
  font-size: var(--text-sm);
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tpl-meta {
  display: flex;
  gap: var(--sp-2);
  font-size: var(--text-xs);
  color: var(--text-3);
  margin-top: 2px;
}
.tpl-src {
  text-transform: uppercase;
}
.tpl-del {
  position: absolute;
  top: 6px;
  right: 4px;
  border: 0;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 2px;
  border-radius: 6px;
  opacity: 0;
  transition: opacity 0.16s ease, color 0.16s ease;
}
.tpl-item:hover .tpl-del {
  opacity: 1;
}
.tpl-del:hover {
  color: var(--danger, #e5484d);
}
.editor-pane {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--card);
  padding: var(--sp-3) var(--sp-4) var(--sp-3);
  min-width: 0;
}
.editor-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.name-input {
  max-width: 260px;
}
.editor-strategy {
  font-size: var(--text-sm);
  color: var(--text-2);
  background: var(--hover-bg);
  border-radius: 999px;
  padding: 2px var(--sp-3);
}
.editor-badges {
  display: flex;
  gap: var(--sp-2);
  margin-left: auto;
}
.badge {
  font-size: var(--text-xs);
  border-radius: 999px;
  padding: 2px var(--sp-2);
  border: 1px solid var(--line);
}
.badge--err {
  color: #b42318;
  border-color: #f4c7c3;
  background: #fdf2f1;
}
.badge--warn {
  color: #b54708;
  border-color: #f5d9b8;
  background: #fdf7ee;
}
.badge--ok {
  color: #0f7b53;
  border-color: #c6e7d8;
  background: #f1faf6;
}
.badge--owner {
  color: #1d4ed8;
  border-color: #c7d7fe;
  background: #eff4ff;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.editor-tabs {
  margin-top: 4px;
}
.form-scroll,
.comp-scroll,
.json-scroll,
.diff-scroll {
  max-height: calc(100vh - 380px);
  overflow: auto;
  padding-right: var(--sp-1);
}
/* v0.10.0 B4：导入进度条 */
.import-progress {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-4);
  margin-bottom: 12px;
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
}
.import-progress-track {
  flex: 1;
  height: 6px;
  border-radius: 999px;
  background: var(--hover-bg);
  overflow: hidden;
}
.import-progress-bar {
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #409eff);
  transition: width 0.25s ease;
  animation: import-pulse 1.1s ease-in-out infinite;
}
@keyframes import-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
.import-progress-text {
  font-size: var(--text-sm);
  color: var(--text-2);
  white-space: nowrap;
}
.form-tip {
  font-size: var(--text-sm);
  color: var(--text-2);
  margin: 0 0 10px;
  line-height: 1.6;
}
.form-group {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3) var(--sp-3);
  margin-bottom: 10px;
}
.form-group-head {
  display: flex;
  align-items: baseline;
  gap: var(--sp-3);
  margin-bottom: 4px;
}
/* v0.10.0 B3：分组折叠头 */
.form-group-head--toggle {
  cursor: pointer;
  user-select: none;
  padding: 2px 0;
}
.form-group-head--toggle:hover .form-group-title {
  color: var(--accent, var(--text-1));
}
.form-group-head--toggle.is-collapsed {
  margin-bottom: 0;
}
.group-caret {
  display: inline-block;
  width: 12px;
  font-size: var(--text-xs);
  color: var(--text-3);
  flex: none;
}
.group-count {
  margin-left: auto;
  font-size: var(--text-2xs);
  color: var(--text-3);
  background: var(--hover-bg);
  border-radius: 999px;
  padding: 1px var(--sp-2);
  flex: none;
}
/* v0.10.0 G2 动态模块面板 */
.dynamic-group {
  border-style: dashed;
}
.dynamic-empty {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-2) 0;
}
.dynamic-row {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr) auto;
  gap: var(--sp-2);
  align-items: center;
  padding: var(--sp-1) 0;
}
.dynamic-key {
  font-size: var(--text-sm);
  color: var(--text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dynamic-add {
  display: flex;
  gap: var(--sp-2);
  margin-top: 8px;
}
.dynamic-add .n-input {
  flex: 1;
}
.form-group-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-1);
}
.form-group-hint {
  font-size: var(--text-xs);
  color: var(--text-3);
}
.form-loading {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-5);
}
.comp-tip {
  font-size: var(--text-sm);
  color: var(--text-3);
  margin: 4px 0 10px;
  line-height: 1.6;
}
.comp-app {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3) var(--sp-3);
  margin-bottom: 10px;
}
.comp-app-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: 8px;
}
.comp-app-name {
  font-size: var(--text-md);
  font-weight: 600;
}
.comp-app-count {
  font-size: var(--text-xs);
  color: var(--text-3);
}
.comp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: var(--sp-2);
}
.comp-cell {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  padding: var(--sp-2) var(--sp-2);
  cursor: pointer;
  font-size: var(--text-sm);
  transition: background 0.16s ease, border-color 0.16s ease;
}
.comp-cell:hover {
  background: var(--hover-bg);
  border-color: var(--hover-line);
}
.comp-cell.on {
  border-color: #f0c2be;
  background: #fdf4f3;
}
.comp-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.comp-id {
  font-size: var(--text-2xs);
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.comp-extra {
  margin-top: 12px;
}
.comp-extra-head {
  font-size: var(--text-sm);
  color: var(--text-2);
  margin-bottom: 4px;
}
.comp-extra-body {
  margin: 0;
  font-size: var(--text-xs);
  background: var(--field);
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius-sm);
  padding: var(--sp-2) var(--sp-3);
  max-height: 180px;
  overflow: auto;
}
.diff-notes {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  margin-bottom: 10px;
}
.diff-note {
  font-size: var(--text-sm);
  color: #0f7b53;
  background: #f1faf6;
  border: 1px solid #c6e7d8;
  border-radius: var(--ctl-radius-sm);
  padding: var(--sp-2) var(--sp-3);
}
.diff-empty {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-3) 2px;
}
.diff-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.diff-row {
  font-size: var(--text-sm);
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--text-2);
  padding: var(--sp-1) var(--sp-2);
  border-bottom: 1px dashed var(--line-soft);
}
.issue-panel {
  border-top: 1px solid var(--line-soft);
  margin-top: 8px;
  padding-top: var(--sp-2);
}
.issue-head {
  font-size: var(--text-sm);
  color: var(--text-2);
  margin-bottom: 4px;
}
.issue-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 132px;
  overflow: auto;
}
.issue-row {
  display: grid;
  grid-template-columns: 44px minmax(120px, 220px) minmax(0, 1fr);
  gap: var(--sp-2);
  font-size: var(--text-xs);
  padding: 3px 0;
  align-items: baseline;
}
.issue-level {
  font-weight: 600;
}
.issue-row--error .issue-level {
  color: #b42318;
}
.issue-row--warn .issue-level {
  color: #b54708;
}
.issue-path {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.issue-msg {
  color: var(--text-2);
}
.lookup-tip {
  font-size: var(--text-sm);
  color: var(--text-2);
  line-height: 1.6;
  margin: 0 0 8px;
}
.lookup-result {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.lookup-row {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3);
}
.lookup-name {
  font-size: var(--text-md);
  font-weight: 600;
}
.lookup-meta {
  display: flex;
  gap: var(--sp-3);
  flex-wrap: wrap;
  font-size: var(--text-xs);
  color: var(--text-3);
  margin-top: 3px;
}
.editor-foot {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  border-top: 1px solid var(--line-soft);
  margin-top: 10px;
  padding-top: var(--sp-3);
}
@media (max-width: 900px) {
  .strategy-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .tpl-pane {
    max-height: 180px;
  }
  .form-scroll,
  .comp-scroll,
  .json-scroll,
  .diff-scroll {
    max-height: none;
  }
}
</style>
