<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import LucideIcon from '../components/LucideIcon.vue';
import CopyIcon from '../components/CopyIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import SectionTabs from '../components/SectionTabs.vue';
import RuleGroupsView from './RuleGroupsView.vue';
import WafAccessTab from '../components/WafAccessTab.vue';
// v0.10.0：策略编辑器并入规则页 Tab，按需加载避免拖慢规则列表首屏
const StrategyView = defineAsyncComponent(() => import('./StrategyView.vue'));
import ConditionEditor from '../components/rewrite/ConditionEditor.vue';
import RewriteToolsPanel from '../components/rewrite/RewriteToolsPanel.vue';
import JsonFieldEditor from '../components/JsonFieldEditor.vue';
import { formatBytes, gql, listManagedFiles, uploadRuleAsset, ruleDryRun } from '../api';
import { t } from '../i18n';
import { useIsCoarsePointer, useIsMobile } from '../composables/useMedia';
import { useQueryTab } from '../composables/useQueryTab';
import { useLongPressDragSort } from '../composables/useDragSort';
import { dragPressMs } from '../composables/useDragPress';
import { formatTime } from '../utils/time';
import type { BatchResult, ExportResult, ManagedFile, Rule, RuleGroup, UserGroup } from '../types';

const allRules = ref<Rule[]>([]);
/** F7.3：?groupId= 自动开启过滤；allRules 保留全量，过滤只影响展示与批量选择 */
const groupFilter = ref('');
const rules = computed<Rule[]>(() =>
  groupFilter.value ? allRules.value.filter((r) => r.ruleGroupId === groupFilter.value) : allRules.value,
);
const groupFilterName = computed(
  () => ruleGroups.value.find((g) => g.id === groupFilter.value)?.name ?? groupFilter.value,
);
const defaultsApplied = ref(false);
const priorityOverride = ref<number | null>(null);
const route = useRoute();
const router = useRouter();

const loading = ref(false);
const saving = ref(false);
const dialogOpen = ref(false);
const editingId = ref<string | null>(null);

/** G4 新建向导：第一步选规则类型，选定后进入表单且类型锁定 */
const wizardStep = ref<'type' | 'form'>('form');
/** G4 规则类型清单（新建向导用） */
const actionTypes = [
  { value: 'mock', labelKey: 'rules.interceptAndReturn', descKey: 'wizard.mockDesc' },
  { value: 'rewrite', labelKey: 'rules.rewrite', descKey: 'wizard.rewriteDesc' },
  { value: 'passthrough', labelKey: 'rules.passthrough', descKey: 'wizard.passthroughDesc' },
  { value: 'drop', labelKey: 'rules.actionDrop', descKey: 'wizard.dropDesc' },
  { value: 'redirect', labelKey: 'rules.actionRedirect', descKey: 'wizard.redirectDesc' },
  { value: 'block', labelKey: 'rules.actionBlock', descKey: 'wizard.blockDesc' },
] as const;

function chooseActionType(value: string): void {
  form.action = value;
  wizardStep.value = 'form';
  dialogTab.value = value === 'rewrite' ? 'rewrite' : 'basic';
}

/**
 * F10.1 页内 Tab：规则 / 规则组 / WAF 访问控制，状态走 ?tab=（可直达可分享）。
 * 旧 /rule-groups 路由由 router redirect 到 /rules?tab=groups。
 */
const pageTab = useQueryTab('tab', ['rules', 'groups', 'waf', 'strategy'], 'rules');

/** 移动端 ↑↓ 排序按钮已删除（F10.2）：触屏统一长按 300ms 拖拽 */
const isMobile = useIsMobile();
const coarse = useIsCoarsePointer();
const touchUI = computed(() => isMobile.value || coarse.value);

const RULE_FIELDS = `id name enabled priority matchMethod matchPath action mockStatus mockBody
  rewritePatch rewriteJsonPatch rewriteReqBody delayMs note scopeSiteIds
  rewriteMode rewriteResHeaders rewriteReqHeaders rewriteSteps rewriteVariables ruleGroupId userGroupScope
  dropMode redirectTo redirectStatus overrideStatus condition responseFile responseFileType smartContentType
  passthroughMode passthroughUrl passthroughPathMode passthroughPathPrefix
  matchCount execCount lastMatchAt`;

/** 站点列表：作用域下拉用 */
const sites = ref<Array<{ id: string; name: string; listenPort: number }>>([]);
const ruleGroups = ref<RuleGroup[]>([]);
const userGroups = ref<UserGroup[]>([]);
/** 批量模式：按下「多选」后每张卡片左侧出现复选框 */
const batchMode = ref(false);
const selectedIds = ref<string[]>([]);

const form = reactive({
  name: '',
  enabled: true,
  matchMethod: '*',
  matchPath: '/',
  action: 'mock',
  mockStatus: 200,
  mockBody: '{"status":200,"msg":"success","data":null}',
  rewritePatch: '',
  rewriteJsonPatch: '',
  rewriteReqBody: '',
  delayMs: 0,
  note: '',
  scopeSiteIds: [] as string[],
  rewriteMode: 'AUTO',
  rewriteReqHeaders: '{}',
  rewriteResHeaders: '{}',
  rewriteVariables: '{}',
  rewriteSteps: '[]',
  ruleGroupId: '' as string,
  userGroupScope: '',
  // ---- 阶段 B 新增动作字段 ----
  dropMode: 'silent',
  redirectTo: '',
  redirectStatus: 302,
  /** 空串表示不覆盖；提交时转 null */
  overrideStatus: '' as number | '',
  condition: '',
  responseFile: '',
  responseFileType: '',
  smartContentType: true,
  // ---- F10.17 透传字段（action=passthrough 时生效） ----
  passthroughMode: 'inherit',
  passthroughUrl: '',
  passthroughPathMode: 'inherit',
  passthroughPathPrefix: '',
});

const isMock = computed(() => form.action === 'mock');
const isRewrite = computed(() => form.action === 'rewrite');
const isDrop = computed(() => form.action === 'drop');
const isRedirect = computed(() => form.action === 'redirect');
const isBlock = computed(() => form.action === 'block');
/** F10.17：透传动作（转发到站点上游或指定 URL） */
const isPassthrough = computed(() => form.action === 'passthrough');
/** 响应文件只对 mock / rewrite 有意义 */
const showFile = computed(() => isMock.value || isRewrite.value);

/** 弹窗标签页：rewrite 页仅 rewrite 动作存在；json 页集中承载所有 JSON 字段 */
const dialogTab = ref<'basic' | 'condition' | 'rewrite' | 'json'>('basic');

watch(
  () => form.action,
  (next) => {
    if (next !== 'rewrite' && dialogTab.value === 'rewrite') dialogTab.value = 'basic';
  },
);

/** 上传状态（文件大小 / 原始文件名只用于展示，不落库） */
const uploading = ref(false);
const fileSize = ref<number | null>(null);
const fileName = ref('');
const fileInput = ref<HTMLInputElement | null>(null);

function parseScope(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * F7.4：新建规则时按所选组的 defaultParams 预填 A 组 8 项。
 * 只覆盖有明确值的字段；priority 单独记到 priorityOverride，保存时带上。
 */
function applyGroupDefaults(groupId: string): void {
  defaultsApplied.value = false;
  priorityOverride.value = null;
  if (!groupId || editingId.value) return;
  const group = ruleGroups.value.find((g) => g.id === groupId);
  if (!group) return;
  let raw: unknown;
  try {
    raw = JSON.parse(group.defaultParams || '{}') as unknown;
  } catch {
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const d = raw as Record<string, unknown>;
  if (typeof d.enabled === 'boolean') form.enabled = d.enabled;
  if (typeof d.matchMethod === 'string') form.matchMethod = d.matchMethod;
  if (typeof d.action === 'string') form.action = d.action;
  if (typeof d.mockStatus === 'number') form.mockStatus = d.mockStatus;
  if (typeof d.delayMs === 'number') form.delayMs = d.delayMs;
  if (Array.isArray(d.scopeSiteIds)) {
    form.scopeSiteIds = d.scopeSiteIds.filter((v): v is string => typeof v === 'string');
  }
  if (typeof d.userGroupScope === 'string') form.userGroupScope = d.userGroupScope;
  if (typeof d.priority === 'number') priorityOverride.value = d.priority;
  defaultsApplied.value = true;
}

watch(() => form.ruleGroupId, applyGroupDefaults);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{
      rules: Rule[];
      sites: Array<{ id: string; name: string; listenPort: number }>;
      ruleGroups: RuleGroup[];
      userGroups: UserGroup[];
    }>(
      `query { rules { ${RULE_FIELDS} } sites { id name listenPort } ruleGroups { id name description color defaultParams createdAt } userGroups { id name } }`,
    );
    allRules.value = [...data.rules].sort((a, b) => a.priority - b.priority);
    sites.value = data.sites;
    ruleGroups.value = data.ruleGroups ?? [];
    userGroups.value = data.userGroups ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

function openCreate(): void {
  editingId.value = null;
  Object.assign(form, {
    name: '',
    enabled: true,
    matchMethod: '*',
    matchPath: '/',
    action: 'mock',
    mockStatus: 200,
    mockBody: '{"status":200,"msg":"success","data":null}',
    rewritePatch: '',
    rewriteJsonPatch: '',
    rewriteReqBody: '',
    delayMs: 0,
    note: '',
    scopeSiteIds: [],
    rewriteMode: 'AUTO',
    rewriteReqHeaders: '{}',
    rewriteResHeaders: '{}',
    rewriteVariables: '{}',
    rewriteSteps: '[]',
    ruleGroupId: '',
    userGroupScope: '',
    dropMode: 'silent',
    redirectTo: '',
    redirectStatus: 302,
    overrideStatus: '',
    condition: '',
    responseFile: '',
    responseFileType: '',
    smartContentType: true,
    passthroughMode: 'inherit',
    passthroughUrl: '',
    passthroughPathMode: 'inherit',
    passthroughPathPrefix: '',
  });
  // 从规则组页跳来时，新建规则默认归入该组并带入默认参数
  if (groupFilter.value) form.ruleGroupId = groupFilter.value;
  defaultsApplied.value = false;
  priorityOverride.value = null;
  if (form.ruleGroupId) applyGroupDefaults(form.ruleGroupId);
  fileSize.value = null;
  fileName.value = '';
  dialogTab.value = 'basic';
  wizardStep.value = 'type';
  dialogOpen.value = true;
}

function openEdit(rule: Rule): void {
  editingId.value = rule.id;
  Object.assign(form, {
    name: rule.name,
    enabled: rule.enabled,
    matchMethod: rule.matchMethod ?? '*',
    matchPath: rule.matchPath,
    action: rule.action,
    mockStatus: rule.mockStatus ?? 200,
    mockBody: rule.mockBody ?? '',
    rewritePatch: rule.rewritePatch ?? '',
    rewriteJsonPatch: rule.rewriteJsonPatch ?? '',
    rewriteReqBody: rule.rewriteReqBody ?? '',
    delayMs: rule.delayMs ?? 0,
    note: rule.note ?? '',
    scopeSiteIds: parseScope(rule.scopeSiteIds),
    rewriteMode: rule.rewriteMode || 'LEGACY',
    rewriteReqHeaders: rule.rewriteReqHeaders || '{}',
    rewriteResHeaders: rule.rewriteResHeaders || '{}',
    rewriteVariables: rule.rewriteVariables || '{}',
    rewriteSteps: rule.rewriteSteps || '[]',
    ruleGroupId: rule.ruleGroupId ?? '',
    userGroupScope: rule.userGroupScope || '',
    dropMode: rule.dropMode === 'reset' ? 'reset' : 'silent',
    redirectTo: rule.redirectTo ?? '',
    redirectStatus: rule.redirectStatus || 302,
    overrideStatus: rule.overrideStatus ?? '',
    condition: rule.condition ?? '',
    responseFile: rule.responseFile ?? '',
    responseFileType: rule.responseFileType ?? '',
    smartContentType: rule.smartContentType !== false,
    passthroughMode: rule.passthroughMode || 'inherit',
    passthroughUrl: rule.passthroughUrl ?? '',
    passthroughPathMode: rule.passthroughPathMode || 'inherit',
    passthroughPathPrefix: rule.passthroughPathPrefix ?? '',
  });
  defaultsApplied.value = false;
  priorityOverride.value = null;
  fileSize.value = null;
  fileName.value = '';
  dialogTab.value = 'basic';
  wizardStep.value = 'form';
  dialogOpen.value = true;
}

/** 条件编辑器给的是 JSON 文本，保存前先确认能被后端接受 */
function conditionIsValid(): boolean {
  const text = form.condition.trim();
  if (!text) return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 覆盖码：空 → null；非法数字 → null（避免给 GraphQL Int 传 NaN） */
function overrideStatusValue(): number | null {
  if (form.overrideStatus === '') return null;
  const num = Number(form.overrideStatus);
  return Number.isFinite(num) ? num : null;
}

/**
 * 规则路径归一化（v0.10.1）：落库一律带前导斜杠。
 *
 * 旧实现保存前执行 replace(/^\/+/, '') 剥掉前导斜杠，用户输入 "/"（根目录规则）
 * 就变成空串，而匹配层把空串当「通配所有请求」——一条只该匹配根路径的规则
 * 变成了全局拦截。现在改为「补齐」而不是「剥离」：/ = 根，/api/* = 通配，/foo = 精确。
 */
function ensurePathSlash(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '/';
  return s.startsWith('/') ? s : `/${s}`;
}

async function save(): Promise<void> {
  if (!form.name.trim() || !form.matchPath.trim()) {
    ElMessage.warning(t('rules.invalid'));
    return;
  }
  if (!conditionIsValid()) {
    ElMessage.warning(t('condition.jsonInvalid'));
    dialogTab.value = 'condition';
    return;
  }
  if (isRedirect.value && !form.redirectTo.trim()) {
    ElMessage.warning(t('rules.redirectRequired'));
    return;
  }
  saving.value = true;
  const input = {
    name: form.name.trim(),
    enabled: form.enabled,
    matchMethod: form.matchMethod || '*',
    matchPath: ensurePathSlash(form.matchPath),
    action: form.action,
    mockStatus: isMock.value ? Number(form.mockStatus) || 200 : null,
    mockBody: isMock.value ? form.mockBody || null : null,
    rewritePatch: isRewrite.value ? form.rewritePatch || null : null,
    rewriteJsonPatch: isRewrite.value ? form.rewriteJsonPatch || null : null,
    rewriteReqBody: isRewrite.value ? form.rewriteReqBody || null : null,
    delayMs: Number(form.delayMs) || 0,
    note: form.note || null,
    scopeSiteIds: JSON.stringify(form.scopeSiteIds),
    rewriteMode: form.rewriteMode,
    rewriteReqHeaders: form.rewriteReqHeaders || '{}',
    rewriteResHeaders: form.rewriteResHeaders || '{}',
    rewriteVariables: form.rewriteVariables || '{}',
    rewriteSteps: form.rewriteSteps || '[]',
    ruleGroupId: form.ruleGroupId || null,
    userGroupScope: form.userGroupScope || '',
    dropMode: form.dropMode === 'reset' ? 'reset' : 'silent',
    redirectTo: isRedirect.value ? form.redirectTo.trim() : null,
    redirectStatus: Number(form.redirectStatus) || 302,
    overrideStatus: overrideStatusValue(),
    condition: form.condition,
    responseFile: showFile.value ? form.responseFile || null : null,
    responseFileType: showFile.value && !form.smartContentType ? form.responseFileType.trim() || null : null,
    smartContentType: form.smartContentType,
    // F10.17：透传字段仅 passthrough 动作提交，其余动作清空
    passthroughMode: isPassthrough.value ? form.passthroughMode || 'inherit' : null,
    passthroughUrl: isPassthrough.value && form.passthroughMode === 'url' ? form.passthroughUrl.trim() || null : null,
    passthroughPathMode: isPassthrough.value ? form.passthroughPathMode || 'inherit' : null,
    passthroughPathPrefix:
      isPassthrough.value && form.passthroughPathMode === 'prefix'
        ? form.passthroughPathPrefix.trim().replace(/^\/+/, '')
        : null,
  };

  try {
    if (editingId.value) {
      await gql(`mutation($input: UpdateRuleInput!) { updateRule(input: $input) { id } }`, {
        input: { id: editingId.value, ...input },
      });
    } else {
      const priority = priorityOverride.value ?? ((rules.value.at(-1)?.priority ?? 0) + 10);
      await gql(`mutation($input: CreateRuleInput!) { createRule(input: $input) { id } }`, {
        input: { ...input, priority },
      });
      ElMessage.success(t('rules.created'));
    }
    if (editingId.value) ElMessage.success(t('rules.saved'));
    dialogOpen.value = false;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

/* ---------------------------- 响应文件上传 ---------------------------- */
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

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  input.value = '';
  if (!file) return;
  uploading.value = true;
  try {
    const base64 = await readAsBase64(file);
    const result = await uploadRuleAsset(file.name, base64);
    form.responseFile = result.name;
    form.responseFileType = result.contentType;
    fileSize.value = result.size;
    fileName.value = file.name;
    ElMessage.success(t('rules.responseFileUploaded'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    uploading.value = false;
  }
}

function clearFile(): void {
  form.responseFile = '';
  form.responseFileType = '';
  fileSize.value = null;
  fileName.value = '';
}

/* ---------------- v0.9.5 引导走文件管理：从「文件管理 → 规则上传」选择响应文件 ---------------- */
const pickOpen = ref(false);
const pickLoading = ref(false);
const pickRows = ref<ManagedFile[]>([]);

async function openPickDialog(): Promise<void> {
  pickOpen.value = true;
  pickLoading.value = true;
  try {
    // 只列「规则上传」位置（scope=ruleAssets）；文件管理通道上传的文件互相可见但此处不列
    pickRows.value = await listManagedFiles('ruleAssets');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    pickLoading.value = false;
  }
}

function pickManagedFile(row: ManagedFile): void {
  form.responseFile = row.assetName;
  form.responseFileType = row.contentType || '';
  fileSize.value = row.size;
  fileName.value = row.originalName;
  pickOpen.value = false;
  ElMessage.success(t('rules.responseFileManaged'));
}

function onStepsUpdate(value: string): void {
  form.rewriteSteps = value;
}

async function removeRule(): Promise<void> {
  if (!editingId.value) return;
  try {
    await ElMessageBox.confirm(t('common.confirm'), t('rules.editTitle'), { type: 'warning' });
  } catch {
    return;
  }
  try {
    await gql(`mutation($id: ID!) { deleteRule(id: $id) }`, { id: editingId.value });
    ElMessage.success(t('rules.deleted'));
    dialogOpen.value = false;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function toggle(rule: Rule): Promise<void> {
  try {
    await gql(`mutation($id: ID!, $enabled: Boolean!) { toggleRule(id: $id, enabled: $enabled) { id enabled } }`, {
      id: rule.id,
      enabled: rule.enabled,
    });
    ElMessage.success(t('common.saved'));
  } catch (e) {
    rule.enabled = !rule.enabled;
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/* ---------------------------- 排序（唯一一套控件） ---------------------------- */
/**
 * v0.10.1 修复：排序「看起来生效、刷新就回弹」。
 *
 * 根因有两个：
 * 1. 乐观更新只按 `next`（可能是**按组过滤后的子集**）重新编号 10/20/30…，
 *    未显示的规则 priority 不变，于是子集内部和全局排序互相打架。
 *    服务端现在对全集重排，前端也要按同一口径更新，否则刷新前后不一致。
 * 2. 只改 `priority` 字段而不重排数组，`allRules` 顺序不动 —— 而模板 v-for 用的是
 *    数组顺序（`rules` computed 只做 filter，不 sort），所以界面看起来「没变化」。
 *    现在改完 priority 后显式按 priority 重排数组。
 */
async function persistOrder(next: Rule[]): Promise<void> {
  // 提交顺序即用户期望的可见顺序；服务端会把它们摊到全集最前面再整体编号
  const items = next.map((r, i) => ({ id: r.id, priority: (i + 1) * 10 }));
  const visibleIds = new Set(next.map((r) => r.id));
  // 乐观更新：可见集按新顺序，未显示规则整体排在后面（与服务端同口径）
  const merged = [...next, ...allRules.value.filter((r) => !visibleIds.has(r.id))];
  allRules.value = merged
    .map((r, i) => ({ ...r, priority: (i + 1) * 10 }))
    .sort((a, b) => a.priority - b.priority);

  try {
    await gql(`mutation($items: [PriorityInput!]!) { reorderRules(items: $items) }`, { items });
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await load();
  }
}

/** 电脑端旧版 ↑↓ 排序：把第 i 条与相邻条交换后持久化 */
async function moveBy(i: number, delta: number): Promise<void> {
  const to = i + delta;
  if (to < 0 || to >= rules.value.length) return;
  const next = [...rules.value];
  const [moved] = next.splice(i, 1);
  next.splice(to, 0, moved);
  await persistOrder(next);
}

const dragIndex = ref<number | null>(null);
const overIndex = ref<number | null>(null);

function onDragStart(i: number): void {
  if (touchUI.value) return;
  dragIndex.value = i;
}

function onDragOver(i: number): void {
  if (dragIndex.value === null) return;
  overIndex.value = i;
}

async function onDrop(i: number): Promise<void> {
  const from = dragIndex.value;
  dragIndex.value = null;
  overIndex.value = null;
  if (from === null || from === i) return;
  const next = [...rules.value];
  const [moved] = next.splice(from, 1);
  next.splice(i, 0, moved);
  await persistOrder(next);
}

/* ---------------------------- F10.2 移动端长按拖拽 ---------------------------- */
/** 刚拖完的 500ms 内吞掉 click（touchend 后浏览器仍会补发 click，避免拖完弹编辑框） */
let lastReorderAt = 0;

async function reorderRules(from: number, to: number): Promise<void> {
  lastReorderAt = Date.now();
  const next = [...rules.value];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  await persistOrder(next);
}

const {
  armed: lpArmed,
  dragIndex: lpDragIndex,
  overIndex: lpOverIndex,
  onTouchStart: onLpStart,
  onTouchMove: onLpMove,
  onTouchEnd: onLpEnd,
} = useLongPressDragSort({
  enabled: () => touchUI.value && !batchMode.value && pageTab.value === 'rules',
  count: () => rules.value.length,
  onReorder: reorderRules,
  // v0.10.4：门限改为用户可调（设置-外观 40–600ms），每次起手现取，改完立即生效
  pressMs: () => dragPressMs.value,
});

/* ---------------------------- 批量操作 ---------------------------- */
function toggleBatchMode(): void {
  batchMode.value = !batchMode.value;
  if (!batchMode.value) selectedIds.value = [];
}

function toggleSelect(id: string): void {
  const i = selectedIds.value.indexOf(id);
  if (i >= 0) selectedIds.value.splice(i, 1);
  else selectedIds.value.push(id);
}

function onCardClick(rule: Rule): void {
  if (batchMode.value) {
    toggleSelect(rule.id);
    return;
  }
  // 长按拖拽刚结束：吞掉补发的 click，避免拖完直接打开编辑弹窗
  if (Date.now() - lastReorderAt < 500) return;
  openEdit(rule);
}

/* ---------------------------- G6 批量排序对话框 ---------------------------- */
/** 选中规则按当前列表顺序排列（用于弹窗展示与瞬移） */
const batchSortOpen = ref(false);
const batchSortIds = ref<string[]>([]);
const batchSortRules = computed<Rule[]>(() =>
  batchSortIds.value
    .map((id) => rules.value.find((r) => r.id === id))
    .filter((r): r is Rule => Boolean(r)),
);

function openBatchSort(): void {
  if (!selectedIds.value.length) return;
  // 按当前展示顺序排列选中的规则
  batchSortIds.value = rules.value.filter((r) => selectedIds.value.includes(r.id)).map((r) => r.id);
  batchSortOpen.value = true;
}

/** 弹窗里点「↑」：把第 i 条瞬移到第 i-1 条之前，并把新顺序写回 priority */
async function sortMoveUp(i: number): Promise<void> {
  if (i <= 0) return;
  const ids = [...batchSortIds.value];
  const [moved] = ids.splice(i, 1);
  ids.splice(i - 1, 0, moved);
  batchSortIds.value = ids;

  // 选中的规则占据列表里原先的几个位置（槽位）。把它们按新顺序填回这些槽位，
  // 其余规则原地不动；然后整体重算 priority，避免与未选中规则冲突。
  const selectedSet = new Set(ids);
  const slots: number[] = [];
  allRules.value.forEach((r, idx) => {
    if (selectedSet.has(r.id)) slots.push(idx);
  });
  const byId = new Map(allRules.value.map((r) => [r.id, r]));
  const next = [...allRules.value];
  slots.forEach((slot, k) => {
    const rule = byId.get(ids[k]);
    if (rule) next[slot] = rule;
  });
  await persistOrder(next);
}

function selectAll(): void {
  selectedIds.value = selectedIds.value.length === rules.value.length ? [] : rules.value.map((r) => r.id);
}

function onGroupChange(g: string | null): void {
  if (g) void batch('moveRulesToGroup', { groupId: g });
}

/**
 * 批量操作。
 *
 * 每个 mutation 的参数签名不同（GraphQL 会校验「未知参数」），
 * 因此必须按 action 生成各自的 document，不能把所有变量都塞进去——
 * 之前统一塞 enabled/start/step/groupId，导致批量删除直接报
 * 「Unknown argument ...」而整批失败。
 */
async function batch(action: string, extra: Record<string, unknown> = {}): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  const ids = [...selectedIds.value];
  let query = '';
  let vars: Record<string, unknown> = { ids };
  if (action === 'batchToggleRules') {
    query = `mutation($ids: [ID!]!, $enabled: Boolean!) { result: batchToggleRules(ids: $ids, enabled: $enabled) { count } }`;
    vars = { ids, enabled: extra.enabled === true };
  } else if (action === 'batchSetPriority') {
    query = `mutation($ids: [ID!]!, $start: Int!, $step: Int!) { result: batchSetPriority(ids: $ids, start: $start, step: $step) { count } }`;
    vars = { ids, start: Number(extra.start ?? 100), step: Number(extra.step ?? 10) };
  } else if (action === 'moveRulesToGroup') {
    query = `mutation($ids: [ID!]!, $groupId: ID) { result: moveRulesToGroup(ids: $ids, groupId: $groupId) { count } }`;
    vars = { ids, groupId: extra.groupId ?? null };
  } else if (action === 'batchDeleteRules') {
    query = `mutation($ids: [ID!]!) { result: batchDeleteRules(ids: $ids) { count } }`;
  } else {
    ElMessage.error(t('common.failed'));
    return;
  }
  try {
    const data = await gql<{ result: BatchResult }>(query, vars);
    ElMessage.success(t('batch.done', { n: data.result.count }));
    selectedIds.value = [];
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function batchDelete(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    await ElMessageBox.confirm(t('batch.confirmDelete'), t('common.confirm'), { type: 'warning' });
  } catch {
    return;
  }
  await batch('batchDeleteRules');
}

async function exportSelected(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    const data = await gql<{ result: ExportResult }>(
      `mutation($ids: [ID!]!) { result: exportRules(ids: $ids) { json } }`,
      { ids: selectedIds.value },
    );
    const blob = new Blob([data.result.json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rules-export.json';
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function setUserGroupScope(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  let value = '';
  try {
    const res = await ElMessageBox.prompt(t('batch.scopePrompt'), t('batch.scopeTitle'), {
      inputPlaceholder: 'include:g1,g2',
      inputValue: 'include:',
    });
    value = res.value ?? '';
  } catch {
    return;
  }
  try {
    const data = await gql<{ result: BatchResult }>(
      `mutation($ids: [ID!]!, $scope: String!) { result: setRulesUserGroupScope(ids: $ids, scope: $scope) { count } }`,
      { ids: selectedIds.value, scope: value },
    );
    ElMessage.success(t('batch.done', { n: data.result.count }));
    selectedIds.value = [];
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

function actionClass(action: string): string {
  if (action === 'mock') return 'pill--accent';
  if (action === 'rewrite') return 'pill--warn';
  if (action === 'block' || action === 'drop') return 'pill--bad';
  if (action === 'redirect') return 'pill--warn';
  return '';
}

function actionLabel(action: string): string {
  if (action === 'mock') return t('rules.interceptAndReturn');
  if (action === 'rewrite') return t('rules.rewrite');
  if (action === 'drop') return t('rules.actionDrop');
  if (action === 'redirect') return t('rules.actionRedirect');
  if (action === 'block') return t('rules.actionBlock');
  return t('rules.passthrough');
}

/** F7.3：URL 带 groupId 时自动开启过滤；地址变化（含返回清除）即时同步 */
function syncGroupFilter(): void {
  const q = route.query.groupId;
  groupFilter.value = typeof q === 'string' && q.trim() ? q.trim() : '';
}

watch(() => route.query.groupId, syncGroupFilter);

/**
 * F10.5：流量详情「生成规则」跳转（/rules?prefill=...）。
 * prefill 是 traffic drawer 打包的 JSON：method / path / name / note / query。
 * 只预填匹配侧与备注，动作仍由用户选择。
 */
function applyPrefill(): void {
  const raw = route.query.prefill;
  if (typeof raw !== 'string' || !raw.trim()) return;
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    data = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  openCreate();
  if (typeof data.name === 'string' && data.name.trim()) form.name = data.name.trim().slice(0, 120);
  if (typeof data.matchMethod === 'string' && data.matchMethod.trim()) form.matchMethod = data.matchMethod.trim();
  if (typeof data.matchPath === 'string' && data.matchPath.trim()) {
    form.matchPath = ensurePathSlash(data.matchPath);
  }
  if (typeof data.note === 'string' && data.note.trim()) form.note = data.note.trim().slice(0, 500);
  // v0.11.4：响应体 / 状态码预填（mock 规则的核心内容，缺了等于规则不可用）
  if (data.action === 'mock') form.action = 'mock';
  if (typeof data.mockStatus === 'number' && Number.isFinite(data.mockStatus)) {
    form.mockStatus = Math.min(999, Math.max(100, Math.round(data.mockStatus)));
  }
  if (typeof data.mockBody === 'string' && data.mockBody.trim()) form.mockBody = data.mockBody;
  // 生成规则后清掉 query，刷新不会重复弹窗
  void router.replace({ path: '/rules' });
}

/* ---------------------------- F10.6 dry-run ---------------------------- */
const dryRunOpen = ref(false);
const dryRunPath = ref('');
const dryRunIp = ref('');
const dryRunUser = ref('');
const dryRunDevice = ref('');
const dryRunning = ref(false);
const dryRunResult = ref<{ total: number; matchedCount: number; samples: Array<{ ts: string; method: string; path: string; status: number }> } | null>(null);

async function runDryRun(): Promise<void> {
  dryRunning.value = true;
  try {
    const input: {
      path?: string;
      clientIp?: string;
      userName?: string;
      deviceId?: string;
      windowHours: number;
      limit: number;
    } = { windowHours: 24, limit: 200 };
    if (dryRunPath.value.trim()) input.path = dryRunPath.value.trim();
    if (dryRunIp.value.trim()) input.clientIp = dryRunIp.value.trim();
    if (dryRunUser.value.trim()) input.userName = dryRunUser.value.trim();
    if (dryRunDevice.value.trim()) input.deviceId = dryRunDevice.value.trim();
    const result = await ruleDryRun(input);
    dryRunResult.value = {
      total: result.total,
      matchedCount: result.matchedCount,
      samples: result.samples.slice(0, 20).map((s) => ({
        ts: s.ts,
        method: s.method,
        path: s.path,
        status: s.status,
      })),
    };
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    dryRunning.value = false;
  }
}

const RULE_TABS = [
  { to: '/rules?tab=rules', key: 'nav.rules' },
  { to: '/rules?tab=groups', key: 'nav.ruleGroups' },
  { to: '/rules?tab=waf', key: 'nav.wafAccess' },
  // v0.10.0：策略编辑器入口下沉到规则页，手机端从「规则」Tab 即可进入
  { to: '/rules?tab=strategy', key: 'nav.strategy' },
];

/* ---------------- 全局搜索定位（v0.10.1）：?focus=<ruleId> 滚动并高亮该规则 ---------------- */
const focusId = ref('');
let focusTimer = 0;

async function focusRule(): Promise<void> {
  const raw = route.query.focus;
  const id = typeof raw === 'string' ? raw : '';
  if (!id) return;
  focusId.value = id;
  // 目标规则可能被「按组过滤」挡在列表外：先清过滤再找，否则跳过来什么也看不到
  if (groupFilter.value) {
    groupFilter.value = '';
    void router.push({ path: '/rules' });
  }
  await nextTick();
  const el = document.querySelector<HTMLElement>(`[data-rule-id="${CSS.escape(id)}"]`);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  window.clearTimeout(focusTimer);
  focusTimer = window.setTimeout(() => {
    focusId.value = '';
  }, 2600);
}

watch(() => route.query.focus, () => void focusRule());

onMounted(async () => {
  syncGroupFilter();
  await load();
  applyPrefill();
  await focusRule();
});
</script>

<template>
  <div>
    <!-- v0.9.5 反馈：子页 tabs 统一放到最上面（与规则组/WAF 观感一致），标题在导航下方 -->
    <SectionTabs :items="RULE_TABS" :active="`/rules?tab=${pageTab}`" />

    <PageHeader
      v-if="pageTab === 'rules'"
      :title="t('rules.title')"
      :subtitle="touchUI ? t('rules.priorityHintMobile') : t('rules.priorityHintDesktop')"
    >
      <template #actions>
        <button class="btn" :class="{ 'btn--primary': batchMode }" @click="toggleBatchMode">
          {{ batchMode ? t('batch.exit') : t('batch.enter') }}
        </button>
        <button class="btn btn--primary" @click="openCreate">
          <LucideIcon name="plus" :size="14" />
          {{ t('rules.new') }}
        </button>
      </template>
    </PageHeader>

    <!-- ============ Tab 1：规则列表 ============ -->
    <template v-if="pageTab === 'rules'">
    <div v-if="groupFilter" class="group-filter-banner">
      <span>{{ t('ruleFilter.active', { name: groupFilterName }) }}</span>
      <span class="grow"></span>
      <button class="btn btn--sm" @click="groupFilter = ''; void router.push({ path: '/rules' })">
        {{ t('ruleFilter.clear') }}
      </button>
    </div>

    <div v-if="rules.length === 0 && !loading" class="card card--tight empty">{{ t('rules.empty') }}</div>

    <!-- F10.6 dry-run：按条件在最近 24h 样本上试算匹配，不落库 -->
    <details class="cat-group dry-run" :open="dryRunOpen">
      <summary @click.prevent="dryRunOpen = !dryRunOpen">{{ t('rules.dryRun.title') }}</summary>
      <div v-if="dryRunOpen" class="form">
        <div class="grid-2">
          <div class="field">
            <div class="label">{{ t('rules.dryRun.path') }}</div>
            <el-input v-model="dryRunPath" :placeholder="t('rules.dryRun.pathPh')" clearable />
          </div>
          <div class="field">
            <div class="label">{{ t('rules.dryRun.ip') }}</div>
            <el-input v-model="dryRunIp" clearable />
          </div>
          <div class="field">
            <div class="label">{{ t('rules.dryRun.user') }}</div>
            <el-input v-model="dryRunUser" clearable />
          </div>
          <div class="field">
            <div class="label">{{ t('rules.dryRun.device') }}</div>
            <el-input v-model="dryRunDevice" clearable />
          </div>
        </div>
        <div class="row">
          <span class="hint">{{ t('rules.dryRun.hint') }}</span>
          <span class="grow"></span>
          <button class="btn btn--sm btn--primary" :disabled="dryRunning" @click="runDryRun">
            {{ dryRunning ? t('common.loading') : t('rules.dryRun.run') }}
          </button>
        </div>
        <div v-if="dryRunResult" class="dry-run-result">
          <span class="pill">{{ t('rules.dryRun.total', { n: dryRunResult.total }) }}</span>
          <span class="pill pill--accent">{{ t('rules.dryRun.matched', { n: dryRunResult.matchedCount }) }}</span>
          <div v-if="dryRunResult.samples.length" class="dry-samples">
            <div v-for="(s, i) in dryRunResult.samples" :key="i" class="dry-sample mono">
              <span class="muted">{{ formatTime(s.ts) }}</span>
              <span class="pill pill--mono">{{ s.method }}</span>
              <span class="dry-path ellipsis">/{{ s.path }}</span>
              <span class="pill" :class="s.status >= 400 ? 'pill--bad' : 'pill--ok'">{{ s.status }}</span>
            </div>
          </div>
          <div v-else class="hint">{{ t('rules.dryRun.empty') }}</div>
        </div>
      </div>
    </details>

    <div class="rule-list">
      <article
        v-for="(rule, i) in rules"
        :key="rule.id"
        class="rule-card"
        :class="{
          dragging: dragIndex === i || lpDragIndex === i,
          'drag-over': overIndex === i || lpOverIndex === i,
          'lp-armed': lpArmed,
          'rule-focus': focusId === rule.id,
          selecting: batchMode,
          picked: selectedIds.includes(rule.id),
          'insert-before': lpOverIndex === i,
          'insert-after': lpOverIndex === i + 1 && i === rules.length - 1,
        }"
        :data-rule-id="rule.id"
        :data-drag-index="i"
        :draggable="!touchUI && !batchMode"
        @dragstart="onDragStart(i)"
        @dragover.prevent="onDragOver(i)"
        @drop.prevent="onDrop(i)"
        @dragend="dragIndex = null; overIndex = null"
        @touchstart="onLpStart($event, i)"
        @touchmove="onLpMove"
        @touchend="onLpEnd"
        @touchcancel="onLpEnd"
        @click="onCardClick(rule)"
      >
        <!-- v0.10.3：移动端拖拽插入位。拖动中在目标位置显示一条虚线 + ＋号，
             表达「插到这里」而不是「和这张卡交换」。 -->
        <div v-if="lpArmed && lpOverIndex === i" class="insert-marker" aria-hidden="true">
          <LucideIcon name="plus" :size="12" />
        </div>
        <label v-if="batchMode" class="rule-check" @click.stop>
          <input
            type="checkbox"
            :checked="selectedIds.includes(rule.id)"
            @change="toggleSelect(rule.id)"
          />
        </label>
        <div v-if="!touchUI && !batchMode" class="drag-handle" :title="t('rules.dragHint')" aria-hidden="true">
          <LucideIcon name="grip-vertical" :size="14" />
        </div>

        <div class="rule-main">
          <div class="rule-name-row">
            <span class="rule-name ellipsis">{{ rule.name }}</span>
            <span class="pill" :class="actionClass(rule.action)">{{ actionLabel(rule.action) }}</span>
            <span class="pill">{{ rule.enabled ? t('rules.enabled') : t('rules.disabled') }}</span>
            <span v-if="rule.condition" class="pill pill--mono" :title="rule.condition">{{ t('condition.title') }}</span>
            <!-- F10.19 统计列：匹配 / 执行双口径 -->
            <span v-if="(rule.matchCount ?? 0) > 0 || (rule.execCount ?? 0) > 0" class="pill pill--mono rule-stat"
              :title="t('rules.statHint', { m: rule.matchCount ?? 0, e: rule.execCount ?? 0 })">
              {{ t('rules.statShort', { m: rule.matchCount ?? 0, e: rule.execCount ?? 0 }) }}
            </span>
          </div>
          <div class="rule-meta">
            <span class="mono rule-path">{{ rule.matchMethod || '*' }} {{ rule.matchPath }}</span>
            <span class="rule-id mono" :title="`${t('rules.idLabel')} ${rule.id}`">
              <span class="rule-id-text">{{ rule.id }}</span>
              <CopyIcon :value="rule.id" :size="12" :label="t('rules.copyId')" />
            </span>
            <span v-if="rule.note" class="muted rule-note ellipsis">{{ rule.note }}</span>
          </div>
        </div>

        <div v-if="!batchMode" class="rule-side" @click.stop>
          <!-- G5：电脑端恢复旧版 ↑↓ 即时排序按钮（拖拽"提不起来"时的可靠替代） -->
          <div v-if="!touchUI" class="order-btns">
            <button class="btn btn--sm btn--icon" :disabled="i === 0" :title="t('rules.moveUp')" @click="moveBy(i, -1)">
              <LucideIcon name="chevron-up" :size="14" />
            </button>
            <button class="btn btn--sm btn--icon" :disabled="i === rules.length - 1" :title="t('rules.moveDown')" @click="moveBy(i, 1)">
              <LucideIcon name="chevron-down" :size="14" />
            </button>
          </div>
          <el-switch v-model="rule.enabled" @change="toggle(rule)" />
          <button class="btn btn--sm" @click="openEdit(rule)">{{ t('common.edit') }}</button>
        </div>
      </article>
    </div>

    <!-- 批量操作条：固定在底部，给列表留出 padding，不遮挡任何卡片。
         移动端分两行（第一行 全选/已选/删除，第二行 其余动作自动换行），
         避免横向滚动的小按钮条——点按面积小、下拉框根本没法用。 -->
    <div v-if="batchMode" class="batch-dock">
      <div class="batch-dock-inner">
        <div class="batch-dock-head">
          <button class="btn btn--sm" @click="selectAll">
            {{ selectedIds.length === rules.length && rules.length > 0 ? t('batch.clear') : t('batch.selectAll') }}
          </button>
          <span class="batch-count">{{ t('batch.selected', { n: selectedIds.length }) }}</span>
          <span class="grow"></span>
          <button class="btn btn--sm btn--danger" :disabled="!selectedIds.length" @click="batchDelete">
            {{ t('common.delete') }}
          </button>
        </div>
        <div class="batch-dock-actions">
          <!-- G6：批量排序对话框（电脑/手机都能开，放在工具条最前） -->
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="openBatchSort">
            {{ t('batch.sort') }}
          </button>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="batch('batchToggleRules', { enabled: true })">
            {{ t('batch.enable') }}
          </button>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="batch('batchToggleRules', { enabled: false })">
            {{ t('batch.disable') }}
          </button>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="batch('batchSetPriority', { start: 100, step: 10 })">
            {{ t('batch.priority') }}
          </button>
          <el-select
            :placeholder="t('batch.moveToGroup')"
            clearable
            class="batch-select"
            :disabled="!selectedIds.length"
            @change="onGroupChange"
          >
            <el-option v-for="g in ruleGroups" :key="g.id" :label="g.name" :value="g.id" />
          </el-select>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="batch('moveRulesToGroup', { groupId: null })">
            {{ t('batch.moveOut') }}
          </button>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="exportSelected">{{ t('batch.export') }}</button>
          <button class="btn btn--sm" :disabled="!selectedIds.length" @click="setUserGroupScope">
            {{ t('batch.userScope') }}
          </button>
        </div>
      </div>
    </div>

    <el-dialog
      v-model="dialogOpen"
      :title="editingId ? t('rules.editTitle') : t('rules.createTitle')"
      :width="isMobile ? '100%' : '720px'"
      :fullscreen="isMobile"
      align-center
    >
      <!-- v0.10.1：编辑态在弹窗顶部露出规则 ID，方便对日志/审计/客服排查时复制 -->
      <div v-if="editingId" class="dialog-id mono">
        <span class="muted">{{ t('rules.idLabel') }}</span>
        <span class="dialog-id-value" :title="editingId">{{ editingId }}</span>
        <CopyIcon :value="editingId" :size="13" :label="t('rules.copyId')" />
      </div>
      <!-- G4 新建向导：第 1 步选规则类型；建完进入表单后类型锁定 -->
      <div v-if="wizardStep === 'type'" class="wizard-types">
        <p class="wizard-hint">{{ t('wizard.typeHint') }}</p>
        <div class="wizard-grid">
          <button
            v-for="a in actionTypes"
            :key="a.value"
            type="button"
            class="wizard-card"
            @click="chooseActionType(a.value)"
          >
            <span class="wizard-card-title">{{ t(a.labelKey) }}</span>
            <span class="wizard-card-desc">{{ t(a.descKey) }}</span>
          </button>
        </div>
        <p class="hint">{{ t('wizard.lockHint') }}</p>
      </div>

      <el-tabs v-else v-model="dialogTab" class="rule-tabs">
        <!-- ============ 基础设置 ============ -->
        <el-tab-pane :label="t('rules.tabBasic')" name="basic">
          <p class="cat-hint">{{ t('ruleCategories.hint') }}</p>

          <!-- F8.1 分类 1：匹配条件 -->
          <details class="cat-group" open>
            <summary>{{ t('ruleCategories.match') }}</summary>
            <div class="form">
              <div class="field">
                <div class="label">{{ t('rules.name') }}</div>
              <el-input v-model="form.name" />
            </div>

            <div class="grid-2">
              <div class="field">
                <div class="label">{{ t('rules.method') }}</div>
                <el-select v-model="form.matchMethod">
                  <el-option label="*" value="*" />
                  <el-option v-for="m in ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']" :key="m" :label="m" :value="m" />
                </el-select>
              </div>
              <div class="field">
                <div class="label">{{ t('rules.path') }}</div>
                <el-input v-model="form.matchPath" :placeholder="t('rules.pathPlaceholder')" />
                <div class="hint">{{ t('rules.pathHint') }}</div>
              </div>
            </div>

            </div>
          </details>

          <!-- F8.1 分类 2：作用范围（含规则组与默认参数提示） -->
          <details class="cat-group" open>
            <summary>{{ t('ruleCategories.scope') }}</summary>
            <div class="form">
              <div class="field">
                <div class="label">{{ t('rules.scope') }}</div>
              <el-select v-model="form.scopeSiteIds" multiple clearable :placeholder="t('rules.scopeGlobal')">
                <el-option v-for="s in sites" :key="s.id" :label="`${s.name} (:${s.listenPort})`" :value="s.id" />
              </el-select>
              <div class="hint">{{ t('rules.scopeHint') }}</div>
            </div>

            <div class="field">
              <div class="label">{{ t('rules.ruleGroup') }}</div>
              <el-select v-model="form.ruleGroupId" clearable :placeholder="t('rules.noGroup')">
                <el-option v-for="g in ruleGroups" :key="g.id" :label="g.name" :value="g.id" />
              </el-select>
              <div v-if="defaultsApplied" class="hint hint--ok">{{ t('ruleFilter.defaultsApplied') }}</div>
            </div>

            <div class="field">
              <div class="label">{{ t('rules.userGroupScope') }}</div>
              <el-select v-model="form.userGroupScope" clearable :placeholder="t('rules.userScopeNone')">
                <el-option v-for="g in userGroups" :key="g.id" :label="`${t('rules.include')} ${g.name}`" :value="`include:${g.id}`" />
                <el-option v-for="g in userGroups" :key="`x-${g.id}`" :label="`${t('rules.exclude')} ${g.name}`" :value="`exclude:${g.id}`" />
              </el-select>
            </div>

            </div>
          </details>

          <!-- F8.1 分类 3：动作 -->
          <details class="cat-group" open>
            <summary>{{ t('ruleCategories.action') }}</summary>
            <div class="form">
              <div class="grid-2">
                <div class="field">
                  <div class="label">{{ t('rules.action') }}</div>
                <!-- v0.11.8：动作类型允许编辑后修改（此前 disabled，只能删了重建，
                     连带丢掉命中统计与流量历史里的规则引用）。save() 的 payload 已按当前
                     动作自动清空其余动作的专属字段，所以切换后保存即是干净的。 -->
                <el-select v-model="form.action">
                  <el-option :label="t('rules.interceptAndReturn')" value="mock" />
                  <el-option :label="t('rules.rewrite')" value="rewrite" />
                  <el-option :label="t('rules.passthrough')" value="passthrough" />
                  <el-option :label="t('rules.actionDrop')" value="drop" />
                  <el-option :label="t('rules.actionRedirect')" value="redirect" />
                  <el-option :label="t('rules.actionBlock')" value="block" />
                </el-select>
                  <div v-if="editingId" class="hint">{{ t('rules.actionSwitchHint') }}</div>
              </div>
              <div class="field">
                <div class="label">{{ t('rules.delay') }}</div>
                <el-input v-model.number="form.delayMs" type="number" />
              </div>
            </div>

            <!-- drop：断开方式 -->
            <div v-if="isDrop" class="field">
              <div class="label">{{ t('rules.dropMode') }}</div>
              <el-radio-group v-model="form.dropMode">
                <el-radio value="silent">{{ t('rules.dropModeSilent') }}</el-radio>
                <el-radio value="reset">{{ t('rules.dropModeReset') }}</el-radio>
              </el-radio-group>
              <div class="hint">
                {{ form.dropMode === 'reset' ? t('rules.dropModeResetHint') : t('rules.dropModeSilentHint') }}
              </div>
            </div>

            <!-- redirect：目标 + 状态码 -->
            <template v-else-if="isRedirect">
              <div class="field">
                <div class="label">{{ t('rules.redirectTo') }}</div>
                <el-input v-model="form.redirectTo" :placeholder="t('rules.redirectToPlaceholder')" />
                <div class="hint">{{ t('rules.redirectToHint') }}</div>
              </div>
              <div class="field">
                <div class="label">{{ t('rules.redirectStatus') }}</div>
                <el-select v-model="form.redirectStatus">
                  <el-option :label="t('rules.redirect301')" :value="301" />
                  <el-option :label="t('rules.redirect302')" :value="302" />
                  <el-option :label="t('rules.redirect307')" :value="307" />
                  <el-option :label="t('rules.redirect308')" :value="308" />
                </el-select>
              </div>
            </template>

            <!-- block：固定 403，无额外字段 -->
            <p v-else-if="isBlock" class="hint block-hint">{{ t('rules.blockHint') }}</p>

            <!-- F10.17：透传（inherit=站点上游 / url=指定上游 + 路径处理） -->
            <template v-else-if="isPassthrough">
              <div class="field">
                <div class="label">{{ t('rules.passthroughMode') }}</div>
                <el-radio-group v-model="form.passthroughMode">
                  <el-radio value="inherit">{{ t('rules.ptInherit') }}</el-radio>
                  <el-radio value="url">{{ t('rules.ptUrl') }}</el-radio>
                </el-radio-group>
                <div class="hint">{{ form.passthroughMode === 'url' ? t('rules.ptUrlHint') : t('rules.ptInheritHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url'" class="field">
                <div class="label">{{ t('rules.ptUrlLabel') }}</div>
                <el-input v-model="form.passthroughUrl" :placeholder="t('rules.ptUrlPh')" />
                <div class="hint">{{ t('rules.ptUrlSecHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url'" class="field">
                <div class="label">{{ t('rules.ptPathMode') }}</div>
                <el-select v-model="form.passthroughPathMode">
                  <el-option :label="t('rules.ptPathInherit')" value="inherit" />
                  <el-option :label="t('rules.ptPathPrefixOpt')" value="prefix" />
                  <el-option :label="t('rules.ptPathCustom')" value="custom" />
                  <el-option :label="t('rules.ptPathFixed')" value="fixed" />
                </el-select>
                <div class="hint">{{ t('rules.ptPathHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url' && form.passthroughPathMode === 'prefix'" class="field">
                <div class="label">{{ t('rules.ptPathPrefix') }}</div>
                <el-input v-model="form.passthroughPathPrefix" placeholder="api/v2" />
              </div>
            </template>

            <template v-if="isMock">
              <div class="field">
                <div class="label">{{ t('rules.interceptAndReturnStatus') }}</div>
                <el-input v-model.number="form.mockStatus" type="number" />
              </div>
              <div class="field">
                <div class="label">{{ t('rules.interceptAndReturnBody') }}</div>
                <div class="hint">{{ t('rules.mockBodyMovedHint') }}</div>
              </div>
            </template>

            </div>
          </details>

          <!-- F8.1 分类 4：响应改写（含响应文件） -->
          <details class="cat-group" open>
            <summary>{{ t('ruleCategories.rewrite') }}</summary>
            <div class="form">
              <div class="field">
                <div class="label">{{ t('rules.rewriteMode') }}</div>
                <el-select v-model="form.rewriteMode">
                  <el-option label="AUTO" value="AUTO" />
                  <el-option label="LEGACY" value="LEGACY" />
                  <el-option label="HEADERS" value="HEADERS" />
                  <el-option label="STEPS" value="STEPS" />
                </el-select>
                <div class="hint">{{ t('rules.rewriteModeHint') }}</div>
              </div>

              <!-- 响应文件：仅 mock / rewrite -->
              <div v-if="showFile" class="field">
              <div class="label">{{ t('rules.responseFile') }}</div>
              <div class="upload-row">
                <button class="btn btn--sm" type="button" :disabled="uploading" @click="pickFile">
                  {{ uploading ? t('common.loading') : form.responseFile ? t('rules.responseFileReplace') : t('rules.responseFileUpload') }}
                </button>
                <button class="btn btn--sm" type="button" @click="openPickDialog">
                  {{ t('rules.responseFilePick') }}
                </button>
                <span v-if="form.responseFile" class="file-chip mono" :title="form.responseFile">
                  {{ fileName || form.responseFile }}
                  <span class="muted">· {{ form.responseFileType || '—' }}</span>
                  <span class="muted">· {{ t('rules.responseFileSize', { size: fileSize === null ? '—' : formatBytes(fileSize) }) }}</span>
                </span>
                <span v-else class="muted">{{ t('rules.responseFileNone') }}</span>
                <button v-if="form.responseFile" class="btn btn--sm btn--danger" type="button" @click="clearFile">
                  {{ t('rules.responseFileClear') }}
                </button>
              </div>
              <div class="hint">{{ t('rules.responseFileHint') }}</div>
              <div class="hint">{{ t('rules.responseFileManaged') }}</div>
              <div class="switch-row">
                <span class="row-label">{{ t('rules.smartContentType') }}</span>
                <el-switch v-model="form.smartContentType" />
                <span class="hint">{{ t('rules.smartContentTypeHint') }}</span>
              </div>
              <div v-if="!form.smartContentType" class="field field--nested">
                <div class="label">{{ t('rules.responseFileType') }}</div>
                <el-input v-model="form.responseFileType" :placeholder="t('rules.responseFileTypePlaceholder')" />
              </div>
              <!-- F1.11：显式接受 html/htm，后端 AssetService 已支持并智能推断 text/html -->
              <input
                ref="fileInput"
                type="file"
                class="hidden-file"
                accept=".html,.htm,.json,.xml,.css,.js,.mjs,.txt,.csv,.svg,.png,.jpg,.jpeg,.gif,.webp,.ico,.pdf,.woff2,.woff,.ttf,.wasm"
                @change="onFileChange"
              />
            </div>

            </div>
          </details>

          <!-- F8.1 分类 5：高级（备注 / 启停） -->
          <details class="cat-group">
            <summary>{{ t('ruleCategories.advanced') }}</summary>
            <div class="form">
              <div class="grid-2">
                <div class="field">
                  <div class="label">{{ t('rules.note') }}</div>
                <el-input v-model="form.note" />
              </div>
              <div class="field">
                <div class="label">{{ t('rules.enabled') }}</div>
                <el-switch v-model="form.enabled" />
              </div>
              </div>
            </div>
          </details>
        </el-tab-pane>

        <!-- ============ 触发条件 ============ -->
        <el-tab-pane :label="t('rules.tabCondition')" name="condition">
          <ConditionEditor v-model="form.condition" />
          <!-- 覆写上游响应码：与触发条件同页，便于「命中条件 → 改写状态码」一次配好 -->
          <div class="field condition-override">
            <div class="label">{{ t('rules.overrideStatus') }}</div>
            <el-input
              v-model.number="form.overrideStatus"
              type="number"
              :placeholder="t('rules.overrideStatusPlaceholder')"
            />
            <div class="hint">{{ t('rules.overrideStatusHint') }}</div>
          </div>
        </el-tab-pane>

        <!-- ============ 响应改写（仅 rewrite）：可视化步骤工具 + 非 JSON 的请求体 ============ -->
        <el-tab-pane v-if="isRewrite" :label="t('rules.tabRewrite')" name="rewrite">
          <div class="form">
            <RewriteToolsPanel
              :rule-id="editingId ?? ''"
              :steps="form.rewriteSteps"
              @update:steps="onStepsUpdate"
              @appended="form.rewriteMode = 'STEPS'"
            />

            <div class="field">
              <div class="label">{{ t('rules.rewriteReqBody') }}</div>
              <el-input v-model="form.rewriteReqBody" type="textarea" :rows="2" />
            </div>
            <p class="hint">{{ t('rules.jsonFieldsMovedHint') }}</p>
          </div>
        </el-tab-pane>

        <!-- ============ JSON 字段：所有 JSON 配置集中在此，双栏图形化编辑 ============ -->
        <el-tab-pane :label="t('rules.tabJsonFields')" name="json">
          <div v-if="isMock" class="json-field-block">
            <div class="label">{{ t('rules.interceptAndReturnBody') }}</div>
            <JsonFieldEditor v-model="form.mockBody" softParse :max-height="260" :compact="true" />
            <div class="hint">{{ t('rules.interceptAndReturnHint') }}</div>
          </div>

          <template v-if="isRewrite">
            <div class="json-field-block">
              <div class="label">{{ t('rules.rewritePatch') }}</div>
              <JsonFieldEditor v-model="form.rewritePatch" :max-height="220" :compact="true" />
              <div class="hint">{{ t('rules.rewritePatchHint') }}</div>
            </div>
            <div class="json-field-block">
              <div class="label">{{ t('rules.rewriteJsonPatch') }}</div>
              <JsonFieldEditor v-model="form.rewriteJsonPatch" :max-height="200" :compact="true" />
            </div>
            <div class="json-field-block grid-2-json">
              <div>
                <div class="label">{{ t('rules.reqHeaders') }}</div>
                <JsonFieldEditor v-model="form.rewriteReqHeaders" :max-height="180" :compact="true" />
              </div>
              <div>
                <div class="label">{{ t('rules.resHeaders') }}</div>
                <JsonFieldEditor v-model="form.rewriteResHeaders" :max-height="180" :compact="true" />
              </div>
            </div>
            <div class="json-field-block grid-2-json">
              <div>
                <div class="label">{{ t('rules.variables') }}</div>
                <JsonFieldEditor v-model="form.rewriteVariables" :max-height="180" :compact="true" />
              </div>
              <div>
                <div class="label">{{ t('rules.steps') }}</div>
                <JsonFieldEditor v-model="form.rewriteSteps" :max-height="180" :compact="true" />
              </div>
            </div>
          </template>

          <p v-if="!isMock && !isRewrite" class="hint">{{ t('rules.jsonFieldsEmptyHint') }}</p>
        </el-tab-pane>
      </el-tabs>

      <template #footer>
        <div class="row">
          <button v-if="editingId" class="btn btn--sm btn--danger" @click="removeRule">{{ t('common.delete') }}</button>
          <span class="grow"></span>
          <button class="btn" @click="dialogOpen = false">{{ t('common.cancel') }}</button>
          <button v-if="wizardStep === 'form'" class="btn btn--primary" :disabled="saving" @click="save">
            {{ saving ? t('common.loading') : t('common.save') }}
          </button>
        </div>
      </template>
    </el-dialog>

    <!-- v0.9.5：从「文件管理 → 规则上传」选择响应文件（两端目录打通后文件互相可见） -->
    <el-dialog v-model="pickOpen" :title="t('rules.responseFilePickTitle')" width="min(640px, 94vw)" align-center>
      <div v-if="pickLoading" class="hint">{{ t('rules.responseFilePickLoading') }}</div>
      <div v-else-if="pickRows.length === 0" class="hint">{{ t('rules.responseFilePickEmpty') }}</div>
      <div v-else class="pick-list">
        <button
          v-for="row in pickRows"
          :key="row.id"
          class="pick-row"
          type="button"
          @click="pickManagedFile(row)"
        >
          <span class="pick-name ellipsis" :title="row.originalName">{{ row.originalName }}</span>
          <span class="pill pill--mono">{{ row.contentType || t('common.unknown') }}</span>
          <span class="mono muted pick-meta">{{ formatBytes(row.size) }}</span>
          <span class="mono muted pick-meta">{{ formatTime(row.uploadedAt) }}</span>
        </button>
      </div>
    </el-dialog>

    <!-- ============ G6：批量排序对话框（选中多规则后，规则间放 ↑ 按钮瞬移） ============ -->
    <el-dialog v-model="batchSortOpen" :title="t('batch.sortTitle')" width="min(520px, 94vw)" align-center>
      <p class="hint">{{ t('batch.sortHint') }}</p>
      <div class="batch-sort-list">
        <div v-for="(r, i) in batchSortRules" :key="r.id" class="batch-sort-row">
          <span class="batch-sort-no mono">{{ i + 1 }}</span>
          <span class="batch-sort-name ellipsis" :title="r.name">{{ r.name }}</span>
          <span class="pill pill--mono">{{ r.priority }}</span>
          <button
            class="btn btn--sm btn--icon"
            :disabled="i === 0"
            :title="t('rules.moveUp')"
            @click="sortMoveUp(i)"
          >
            <LucideIcon name="chevron-up" :size="14" />
          </button>
          <!-- 相邻两条之间放置瞬移按钮：把下面那条瞬移到上面那条之前 -->
          <span v-if="i < batchSortRules.length - 1" class="batch-sort-link" aria-hidden="true">
            <LucideIcon name="chevron-up" :size="13" />
          </span>
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="batchSortOpen = false">{{ t('common.done') }}</button>
      </template>
    </el-dialog>
    </template>

    <!-- ============ Tab 2：规则组（原 /rule-groups 独立页下沉，旧路径 redirect） ============ -->
    <RuleGroupsView v-else-if="pageTab === 'groups'" />

    <!-- ============ Tab 3：WAF 访问控制（F10.20/F10.21） ============ -->
    <WafAccessTab v-else-if="pageTab === 'waf'" />

    <!-- ============ Tab 4：策略编辑器（v0.10.0 从独立导航下沉，手机端可从「规则」Tab 进入） ============ -->
    <StrategyView v-else-if="pageTab === 'strategy'" />
  </div>
</template>

<style scoped>
.rule-check {
  flex: none;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  cursor: pointer;
}
.rule-check input {
  width: 17px;
  height: 17px;
  accent-color: var(--accent);
  cursor: pointer;
}
.rule-card.selecting {
  cursor: pointer;
}
.rule-card.picked {
  border-color: var(--accent-40);
  background: var(--accent-8);
}
.batch-dock {
  position: fixed;
  left: 232px;
  right: 0;
  bottom: 0;
  z-index: 25;
  padding: 10px 28px calc(10px + env(safe-area-inset-bottom));
  background: var(--surface);
  border-top: 1px solid var(--line);
  box-shadow: var(--shadow-card);
}
.batch-dock-inner {
  max-width: 1180px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-count {
  font-size: 12px;
  color: var(--muted);
}
.batch-dock-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.batch-dock-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  margin-top: 8px;
}
/* 批量条固定后，列表底部要留出等高的空白，否则最后一屏卡片被压住 */
.rule-list {
  padding-bottom: 0;
}
.rule-list:has(+ .batch-dock) {
  padding-bottom: 118px;
}
@media (max-width: 899px) {
  .batch-dock {
    left: 0;
    bottom: 0;
    padding: 10px 12px calc(78px + env(safe-area-inset-bottom));
    border-radius: 16px 16px 0 0;
  }
  /* 手机：动作行换行排布，按钮保证 34px+ 触达高度 */
  .batch-dock-actions .btn--sm {
    min-height: 34px;
  }
  .batch-dock-actions .batch-select {
    flex: 1 1 140px;
    min-width: 0;
  }
  .rule-list:has(+ .batch-dock) {
    padding-bottom: 190px;
  }
}
.batch-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  background: var(--surface);
  border-radius: 12px;
}
.batch-select {
  width: 150px;
}
.rule-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.rule-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--line-soft);
  border-radius: 16px;
  box-shadow: var(--shadow-card);
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
}
/* v0.10.3 插入位：拖动中在卡片上/下缘画虚线 + ＋号，表达「插到这里」 */
.rule-card.insert-before::before {
  content: '';
  position: absolute;
  left: 8px;
  right: 8px;
  top: -7px;
  height: 2px;
  border-radius: 2px;
  background: repeating-linear-gradient(90deg, var(--accent) 0 6px, transparent 6px 12px);
}
.insert-marker {
  position: absolute;
  left: 50%;
  top: -11px;
  transform: translateX(-50%);
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18);
  pointer-events: none;
  z-index: 2;
}
.rule-card:hover {
  border-color: var(--hover-line);
}
.rule-card.dragging {
  opacity: 0.45;
}
/* 长按武装态：卡片微微抬起，提示用户已进入拖拽 */
.rule-card.lp-armed {
  opacity: 0.75;
  transform: scale(1.015);
  box-shadow: 0 10px 26px -12px rgba(16, 24, 40, 0.4);
}
.rule-card.drag-over {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-16);
}
.drag-handle {
  color: var(--muted);
  font-size: 15px;
  line-height: 1;
  cursor: grab;
  user-select: none;
  padding: 0 2px;
}
.rule-main {
  flex: 1;
  min-width: 0;
}
.rule-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.rule-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
  max-width: 45vw;
}
/* 全局搜索跳转后的定位高亮：2.6s 后自动消退，不打断后续操作 */
.rule-focus {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 14%, transparent);
}

/* v0.10.1：规则 ID 常显（排查/客服对单必需），点击右侧图标复制 */
.rule-id {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  max-width: 190px;
  padding: 1px 4px 1px 6px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface-2, rgba(127, 127, 127, 0.06));
  font-size: 11px;
  line-height: 16px;
  color: var(--muted);
}
.rule-id-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dialog-id {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: -6px 0 14px;
  padding: 6px 10px;
  border: 1px dashed var(--line);
  border-radius: 8px;
  font-size: 11.5px;
}
.dialog-id-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rule-meta {
  display: flex;
  align-items: baseline;
  gap: 12px;
  margin-top: 5px;
  font-size: 11.5px;
  color: var(--muted);
  min-width: 0;
}
.rule-path {
  flex: none;
  max-width: 100%;
  font-size: 11.5px;
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rule-note {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
}
.rule-side {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

/* G5 电脑端 ↑↓ 排序按钮 */
.order-btns {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.order-btns .btn--icon {
  padding: 2px 8px;
  line-height: 1.2;
  min-width: 30px;
}

/* G4 新建向导类型选择 */
.wizard-types {
  padding: 4px 2px 10px;
}
.wizard-hint {
  margin: 0 0 14px;
  font-size: 13px;
  color: var(--muted);
}
.wizard-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.wizard-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px;
  text-align: left;
  border: 1px solid var(--border, rgba(128,128,128,.25));
  border-radius: 12px;
  background: var(--card, rgba(128,128,128,.05));
  cursor: pointer;
  transition: transform .18s ease, border-color .18s ease, box-shadow .18s ease;
}
.wizard-card:hover {
  transform: translateY(-2px);
  border-color: var(--accent, #3b82f6);
  box-shadow: 0 8px 24px rgba(0,0,0,.12);
}
.wizard-card-title {
  font-weight: 700;
  font-size: 14px;
}
.wizard-card-desc {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--muted);
}
@media (max-width: 480px) {
  .wizard-grid { grid-template-columns: 1fr; }
}

/* G6 批量排序对话框 */
.batch-sort-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 56vh;
  overflow-y: auto;
}
.batch-sort-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border, rgba(128,128,128,.25));
  border-radius: 10px;
  background: var(--card, rgba(128,128,128,.05));
}
.batch-sort-no {
  color: var(--muted);
  font-size: 12px;
  width: 20px;
  flex: none;
}
.batch-sort-name {
  flex: 1;
  min-width: 0;
  font-weight: 600;
}
.batch-sort-link {
  color: var(--muted);
  font-size: 11px;
  transform: rotate(180deg);
}

.cat-hint {
  margin: 0 0 12px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.cat-group {
  margin-bottom: 10px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--field);
}
.cat-group > summary {
  padding: 11px 0;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--ink);
  cursor: pointer;
  list-style: none;
}
.cat-group > summary::-webkit-details-marker {
  display: none;
}
.cat-group > summary::before {
  content: '▸';
  margin-right: 7px;
  color: var(--accent);
}
.cat-group[open] > summary::before {
  content: '▾';
}
.cat-group > .form {
  padding-bottom: 12px;
}
.group-filter-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 9px 12px;
  border: 1px solid var(--accent-24);
  border-radius: 12px;
  background: var(--accent-8);
  font-size: 12px;
  color: var(--ink-2);
}
.grow {
  flex: 1;
}
.hint--ok {
  color: var(--ok);
}
.rule-stat {
  font-variant-numeric: tabular-nums;
}
.dry-run {
  margin-bottom: 14px;
}
.dry-run .form {
  padding-top: 4px;
}
.dry-run-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dry-samples {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 240px;
  overflow-y: auto;
}
.dry-sample {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--ink-2);
  min-width: 0;
}
.dry-path {
  flex: 1;
  min-width: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.field > .label {
  display: block;
  margin-bottom: 6px;
}
.field--nested {
  margin-top: 10px;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.rule-tabs :deep(.el-tabs__header) {
  margin-bottom: 16px;
}
.hint {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.block-hint {
  padding: 8px 10px;
  border: 1px dashed var(--line);
  border-radius: 10px;
  margin: 0;
}
.upload-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.file-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--field);
  font-size: 11.5px;
  color: var(--ink-2);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.switch-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.switch-row .row-label {
  font-size: 12px;
  color: var(--ink-2);
}
.switch-row .hint {
  margin: 0;
}
.hidden-file {
  display: none;
}

/* 响应文件选择（文件管理 → 规则上传） */
.pick-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 52vh;
  overflow-y: auto;
}
.pick-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.pick-row:hover {
  border-color: var(--accent);
  background: var(--accent-8);
}
.pick-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}
.pick-meta {
  flex: none;
  font-size: 11px;
}

@media (max-width: 899px) {
  .rule-card {
    flex-wrap: wrap;
    align-items: flex-start;
    padding: 12px 14px;
  }
  .rule-name {
    max-width: 62vw;
  }
  .rule-meta {
    flex-direction: column;
    gap: 3px;
  }
  .rule-path {
    flex: 1;
    min-width: 0;
    max-width: 100%;
  }
  .rule-note {
    display: block;
    width: 100%;
  }
  .rule-side {
    width: 100%;
    justify-content: flex-end;
    margin-top: 4px;
  }
  .grid-2 {
    grid-template-columns: 1fr;
  }
}

/* 触发条件页：覆写上游响应码与条件同页，视觉上与条件区隔开 */
.condition-override {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px dashed var(--line);
}
/* JSON 字段页：每个字段用卡片分隔，双栏编辑器紧凑排布 */
.json-field-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 18px;
}
.json-field-block > .label {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--ink);
}
.grid-2-json {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.grid-2-json > div {
  min-width: 0;
}
@media (max-width: 899px) {
  .grid-2-json {
    grid-template-columns: 1fr;
  }
}
</style>
