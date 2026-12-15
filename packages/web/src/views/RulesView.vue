<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { NInput, NInputNumber, NModal, NRadio, NRadioGroup, NSelect, NSwitch, NTabPane, NTabs } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import CopyIcon from '../components/CopyIcon.vue';
import PageHeader from '../components/PageHeader.vue';
// v2.0.0-a14：规则组管理 / WAF 策略合并到规则页的弹窗，按需加载
const RuleGroupsPanel = defineAsyncComponent(() => import('./RuleGroupsView.vue'));
const WafPolicyPanel = defineAsyncComponent(() => import('../components/WafAccessTab.vue'));
import ConditionEditor from '../components/rewrite/ConditionEditor.vue';
import RewriteToolsPanel from '../components/rewrite/RewriteToolsPanel.vue';
import JsonFieldEditor from '../components/JsonFieldEditor.vue';
import { formatBytes, gql, listManagedFiles, uploadRuleAsset } from '../api';
import { t } from '../i18n';
import { useIsCoarsePointer, useIsMobile } from '../composables/useMedia';
import { useLongPressDragSort } from '../composables/useDragSort';
import { dragPressMs } from '../composables/useDragPress';
import { formatTime } from '../utils/time';
import type { BatchResult, ExportResult, ManagedFile, Rule, RuleGroup, UserGroup } from '../types';

/** v2.0.0-a14：规则组管理 / WAF 策略弹窗（原独立 Tab 收敛进规则页） */
const groupsDialogOpen = ref(false);
const wafDialogOpen = ref(false);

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

/* ---------- Naive UI NSelect options（原 NSelect options） ---------- */
const methodOptions = [
  { label: '*', value: '*' },
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ label: m, value: m })),
];
const siteOptions = computed(() =>
  sites.value.map((s) => ({ label: `${s.name} (:${s.listenPort})`, value: s.id })),
);
const ruleGroupOptions = computed(() => ruleGroups.value.map((g) => ({ label: g.name, value: g.id })));
const userGroupScopeOptions = computed(() =>
  userGroups.value.flatMap((g) => [
    { label: `${t('rules.include')} ${g.name}`, value: `include:${g.id}` },
    { label: `${t('rules.exclude')} ${g.name}`, value: `exclude:${g.id}` },
  ]),
);
const actionOptions = computed(() => [
  { label: t('rules.interceptAndReturn'), value: 'mock' },
  { label: t('rules.rewrite'), value: 'rewrite' },
  { label: t('rules.passthrough'), value: 'passthrough' },
  { label: t('rules.actionDrop'), value: 'drop' },
  { label: t('rules.actionRedirect'), value: 'redirect' },
  { label: t('rules.actionBlock'), value: 'block' },
]);
const redirectStatusOptions = [
  { label: '301', value: 301 },
  { label: '302', value: 302 },
  { label: '307', value: 307 },
  { label: '308', value: 308 },
];
const passthroughPathModeOptions = computed(() => [
  { label: t('rules.ptPathInherit'), value: 'inherit' },
  { label: t('rules.ptPathPrefixOpt'), value: 'prefix' },
  { label: t('rules.ptPathCustom'), value: 'custom' },
  { label: t('rules.ptPathFixed'), value: 'fixed' },
]);
const rewriteModeOptions = [
  { label: 'AUTO', value: 'AUTO' },
  { label: 'LEGACY', value: 'LEGACY' },
  { label: 'HEADERS', value: 'HEADERS' },
  { label: 'STEPS', value: 'STEPS' },
];
/** 响应文件只对 mock / rewrite 有意义 */
const showFile = computed(() => isMock.value || isRewrite.value);

/** 弹窗标签页：rewrite 页仅 rewrite 动作存在；json 页集中承载所有 JSON 字段 */
const dialogTab = ref<'basic' | 'condition' | 'rewrite' | 'json'>('basic');
/** 批量移动到分组的下拉选中值（Naive NSelect 受控） */
const batchGroupId = ref<string | null>(null);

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
  enabled: () => touchUI.value && !batchMode.value,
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
    <PageHeader
      :title="t('rules.title')"
      :subtitle="touchUI ? t('rules.priorityHintMobile') : t('rules.priorityHintDesktop')"
    >
      <template #actions>
        <!-- v2.0.0-a14：规则组 / WAF 收敛为规则页内的管理弹窗 -->
        <button class="btn" @click="groupsDialogOpen = true" :title="t('rules.manageGroupsHint')">
          <LucideIcon name="layers" :size="14" />
          {{ t('rules.manageGroups') }}
        </button>
        <button class="btn" @click="wafDialogOpen = true" :title="t('rules.wafPolicyHint')">
          <LucideIcon name="shield" :size="14" />
          {{ t('rules.wafPolicy') }}
        </button>
        <button class="btn" :class="{ 'btn--primary': batchMode }" @click="toggleBatchMode">
          {{ batchMode ? t('batch.exit') : t('batch.enter') }}
        </button>
        <button class="btn btn--primary" @click="openCreate">
          <LucideIcon name="plus" :size="14" />
          {{ t('rules.new') }}
        </button>
      </template>
    </PageHeader>

    <!-- ============ 规则列表 ============ -->
    <div v-if="groupFilter" class="group-filter-banner">
      <span>{{ t('ruleFilter.active', { name: groupFilterName }) }}</span>
      <span class="grow"></span>
      <button class="btn btn--sm" @click="groupFilter = ''; void router.push({ path: '/site-routing', query: { view: 'route', tab: 'rules' } })">
        {{ t('ruleFilter.clear') }}
      </button>
    </div>

    <div v-if="rules.length === 0 && !loading" class="card card--tight empty">{{ t('rules.empty') }}</div>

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
          <NSwitch v-model:value="rule.enabled" @update:value="toggle(rule)" />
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
          <NSelect
            v-model:value="batchGroupId"
            :options="ruleGroupOptions"
            :placeholder="t('batch.moveToGroup')"
            clearable
            class="batch-select"
            :disabled="!selectedIds.length"
            @update:value="(v: unknown) => onGroupChange((v ?? null) as string | null)"
          />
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

    <NModal
      :show="dialogOpen"
      preset="card"
      :title="editingId ? t('rules.editTitle') : t('rules.createTitle')"
      :style="{ width: isMobile ? '100%' : '720px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="dialogOpen = $event"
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

      <NTabs v-else v-model:value="dialogTab" type="line" class="rule-tabs">
        <!-- ============ 基础设置 ============ -->
        <NTabPane :tab="t('rules.tabBasic')" name="basic">
          <p class="cat-hint">{{ t('ruleCategories.hint') }}</p>

          <!-- F8.1 分类 1：匹配条件 -->
          <details class="cat-group" open>
            <summary>{{ t('ruleCategories.match') }}</summary>
            <div class="form">
              <div class="field">
                <div class="label">{{ t('rules.name') }}</div>
              <NInput v-model:value="form.name" />
            </div>

            <div class="grid-2">
              <div class="field">
                <div class="label">{{ t('rules.method') }}</div>
                <NSelect v-model:value="form.matchMethod" :options="methodOptions" />
              </div>
              <div class="field">
                <div class="label">{{ t('rules.path') }}</div>
                <NInput v-model:value="form.matchPath" :placeholder="t('rules.pathPlaceholder')" />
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
              <NSelect v-model:value="form.scopeSiteIds" :options="siteOptions" multiple clearable :placeholder="t('rules.scopeGlobal')" />
              <div class="hint">{{ t('rules.scopeHint') }}</div>
            </div>

            <div class="field">
              <div class="label">{{ t('rules.ruleGroup') }}</div>
              <NSelect v-model:value="form.ruleGroupId" :options="ruleGroupOptions" clearable :placeholder="t('rules.noGroup')" />
              <div v-if="defaultsApplied" class="hint hint--ok">{{ t('ruleFilter.defaultsApplied') }}</div>
            </div>

            <div class="field">
              <div class="label">{{ t('rules.userGroupScope') }}</div>
              <NSelect v-model:value="form.userGroupScope" :options="userGroupScopeOptions" clearable :placeholder="t('rules.userScopeNone')" />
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
                <NSelect v-model:value="form.action" :options="actionOptions" />
                  <div v-if="editingId" class="hint">{{ t('rules.actionSwitchHint') }}</div>
              </div>
              <div class="field">
                <div class="label">{{ t('rules.delay') }}</div>
                <NInputNumber v-model:value="form.delayMs" :min="0" />
              </div>
            </div>

            <!-- drop：断开方式 -->
            <div v-if="isDrop" class="field">
              <div class="label">{{ t('rules.dropMode') }}</div>
              <NRadioGroup v-model:value="form.dropMode">
                <NRadio value="silent">{{ t('rules.dropModeSilent') }}</NRadio>
                <NRadio value="reset">{{ t('rules.dropModeReset') }}</NRadio>
              </NRadioGroup>
              <div class="hint">
                {{ form.dropMode === 'reset' ? t('rules.dropModeResetHint') : t('rules.dropModeSilentHint') }}
              </div>
            </div>

            <!-- redirect：目标 + 状态码 -->
            <template v-else-if="isRedirect">
              <div class="field">
                <div class="label">{{ t('rules.redirectTo') }}</div>
                <NInput v-model="form.redirectTo" :placeholder="t('rules.redirectToPlaceholder')" />
                <div class="hint">{{ t('rules.redirectToHint') }}</div>
              </div>
              <div class="field">
                <div class="label">{{ t('rules.redirectStatus') }}</div>
                <NSelect v-model:value="form.redirectStatus" :options="redirectStatusOptions" />
              </div>
            </template>

            <!-- block：固定 403，无额外字段 -->
            <p v-else-if="isBlock" class="hint block-hint">{{ t('rules.blockHint') }}</p>

            <!-- F10.17：透传（inherit=站点上游 / url=指定上游 + 路径处理） -->
            <template v-else-if="isPassthrough">
              <div class="field">
                <div class="label">{{ t('rules.passthroughMode') }}</div>
                <NRadioGroup v-model:value="form.passthroughMode">
                  <NRadio value="inherit">{{ t('rules.ptInherit') }}</NRadio>
                  <NRadio value="url">{{ t('rules.ptUrl') }}</NRadio>
                </NRadioGroup>
                <div class="hint">{{ form.passthroughMode === 'url' ? t('rules.ptUrlHint') : t('rules.ptInheritHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url'" class="field">
                <div class="label">{{ t('rules.ptUrlLabel') }}</div>
                <NInput v-model="form.passthroughUrl" :placeholder="t('rules.ptUrlPh')" />
                <div class="hint">{{ t('rules.ptUrlSecHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url'" class="field">
                <div class="label">{{ t('rules.ptPathMode') }}</div>
                <NSelect v-model:value="form.passthroughPathMode" :options="passthroughPathModeOptions" />
                <div class="hint">{{ t('rules.ptPathHint') }}</div>
              </div>
              <div v-if="form.passthroughMode === 'url' && form.passthroughPathMode === 'prefix'" class="field">
                <div class="label">{{ t('rules.ptPathPrefix') }}</div>
                <NInput v-model="form.passthroughPathPrefix" placeholder="api/v2" />
              </div>
            </template>

            <template v-if="isMock">
              <div class="field">
                <div class="label">{{ t('rules.interceptAndReturnStatus') }}</div>
                <NInputNumber v-model:value="form.mockStatus" :min="0" :max="599" />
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
                <NSelect v-model:value="form.rewriteMode" :options="rewriteModeOptions" />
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
                <NSwitch v-model:value="form.smartContentType" />
                <span class="hint">{{ t('rules.smartContentTypeHint') }}</span>
              </div>
              <div v-if="!form.smartContentType" class="field field--nested">
                <div class="label">{{ t('rules.responseFileType') }}</div>
                <NInput v-model:value="form.responseFileType" :placeholder="t('rules.responseFileTypePlaceholder')" />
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
                <NInput v-model:value="form.note" />
              </div>
              <div class="field">
                <div class="label">{{ t('rules.enabled') }}</div>
                <NSwitch v-model:value="form.enabled" />
              </div>
              </div>
            </div>
          </details>
        </NTabPane>

        <!-- ============ 触发条件 ============ -->
        <NTabPane :tab="t('rules.tabCondition')" name="condition">
          <ConditionEditor v-model="form.condition" />
          <!-- 覆写上游响应码：与触发条件同页，便于「命中条件 → 改写状态码」一次配好 -->
          <div class="field condition-override">
            <div class="label">{{ t('rules.overrideStatus') }}</div>
            <NInput
              :value="form.overrideStatus === '' ? '' : String(form.overrideStatus)"
              :placeholder="t('rules.overrideStatusPlaceholder')"
              @update:value="(v: string) => (form.overrideStatus = v === '' ? '' : Number(v))"
            />
            <div class="hint">{{ t('rules.overrideStatusHint') }}</div>
          </div>
        </NTabPane>

        <!-- ============ 响应改写（仅 rewrite）：可视化步骤工具 + 非 JSON 的请求体 ============ -->
        <NTabPane v-if="isRewrite" :tab="t('rules.tabRewrite')" name="rewrite">
          <div class="form">
            <RewriteToolsPanel
              :rule-id="editingId ?? ''"
              :steps="form.rewriteSteps"
              @update:steps="onStepsUpdate"
              @appended="form.rewriteMode = 'STEPS'"
            />

            <div class="field">
              <div class="label">{{ t('rules.rewriteReqBody') }}</div>
              <NInput v-model:value="form.rewriteReqBody" type="textarea" :rows="2" />
            </div>
            <p class="hint">{{ t('rules.jsonFieldsMovedHint') }}</p>
          </div>
        </NTabPane>

        <!-- ============ JSON 字段：所有 JSON 配置集中在此，双栏图形化编辑 ============ -->
        <NTabPane :tab="t('rules.tabJsonFields')" name="json">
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
        </NTabPane>
      </NTabs>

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
    </NModal>

    <!-- v0.9.5：从「文件管理 → 规则上传」选择响应文件（两端目录打通后文件互相可见） -->
    <NModal
      :show="pickOpen"
      preset="card"
      :title="t('rules.responseFilePickTitle')"
      :style="{ width: 'min(640px, 94vw)' }"
      :bordered="false"
      @update:show="pickOpen = $event"
    >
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
    </NModal>

    <!-- ============ G6：批量排序对话框（选中多规则后，规则间放 ↑ 按钮瞬移） ============ -->
    <NModal
      :show="batchSortOpen"
      preset="card"
      :title="t('batch.sortTitle')"
      :style="{ width: 'min(520px, 94vw)' }"
      :bordered="false"
      @update:show="batchSortOpen = $event"
    >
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
    </NModal>

    <!-- ============ v2.0.0-a14：规则组管理（原独立 Tab 收敛为弹窗） ============ -->
    <NModal
      :show="groupsDialogOpen"
      preset="card"
      :title="t('rules.manageGroups')"
      :style="{ width: 'min(900px, 96vw)' }"
      :bordered="false"
      @update:show="groupsDialogOpen = $event"
    >
      <RuleGroupsPanel v-if="groupsDialogOpen" />
    </NModal>

    <!-- ============ v2.0.0-a14：新建 WAF 策略（CIDR / 国家，对齐 CF，无设备号维度） ============ -->
    <NModal
      :show="wafDialogOpen"
      preset="card"
      :title="t('rules.wafPolicy')"
      :style="{ width: 'min(900px, 96vw)' }"
      :bordered="false"
      @update:show="wafDialogOpen = $event"
    >
      <WafPolicyPanel v-if="wafDialogOpen" />
    </NModal>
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
  padding: var(--sp-3) var(--sp-7) calc(var(--sp-3) + env(safe-area-inset-bottom));
  background: var(--surface);
  border-top: 1px solid var(--line);
  box-shadow: var(--shadow-card);
}
.batch-dock-inner {
  max-width: 1180px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.batch-count {
  font-size: var(--text-sm);
  color: var(--muted);
}
.batch-dock-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
}
.batch-dock-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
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
    padding: var(--sp-3) var(--sp-3) calc(78px + env(safe-area-inset-bottom));
    border-radius: var(--radius-tile) var(--radius-tile) 0 0;
  }
  /* 手机：动作行换行排布，按钮保证触达高度（不小于 34px） */
  .batch-dock-actions .btn--sm {
    min-height: max(var(--ctl-h-sm), 34px);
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
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 8px;
  background: var(--surface);
  border-radius: var(--ctl-radius);
}
.batch-select {
  width: 150px;
}
.rule-list {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.rule-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-4) var(--sp-4);
  background: var(--surface);
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-tile);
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
  font-size: var(--text-lg);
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
  gap: var(--sp-2);
  min-width: 0;
  flex-wrap: wrap;
}
.rule-name {
  font-size: var(--text-md);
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
  padding: 1px var(--sp-1) 1px var(--sp-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface-2, rgba(127, 127, 127, 0.06));
  font-size: var(--text-xs);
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
  gap: var(--sp-2);
  margin: -6px 0 14px;
  padding: var(--sp-2) var(--sp-3);
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius-sm);
  font-size: var(--text-xs);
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
  gap: var(--sp-3);
  margin-top: 5px;
  font-size: var(--text-xs);
  color: var(--muted);
  min-width: 0;
}
.rule-path {
  flex: none;
  max-width: 100%;
  font-size: var(--text-xs);
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rule-note {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
}
.rule-side {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex: none;
}

/* G5 电脑端 ↑↓ 排序按钮 */
.order-btns {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.order-btns .btn--icon {
  padding: 2px var(--sp-2);
  line-height: 1.2;
  min-width: 30px;
}

/* G4 新建向导类型选择 */
.wizard-types {
  padding: var(--sp-1) 2px var(--sp-3);
}
.wizard-hint {
  margin: 0 0 14px;
  font-size: var(--text-md);
  color: var(--muted);
}
.wizard-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.wizard-card {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  padding: var(--sp-4);
  text-align: left;
  border: 1px solid var(--border, rgba(128,128,128,.25));
  border-radius: var(--ctl-radius);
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
  font-size: var(--text-md);
}
.wizard-card-desc {
  font-size: var(--text-xs);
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
  gap: var(--sp-1);
  max-height: 56vh;
  overflow-y: auto;
}
.batch-sort-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--border, rgba(128,128,128,.25));
  border-radius: var(--ctl-radius);
  background: var(--card, rgba(128,128,128,.05));
}
.batch-sort-no {
  color: var(--muted);
  font-size: var(--text-sm);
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
  font-size: var(--text-xs);
  transform: rotate(180deg);
}

.cat-hint {
  margin: 0 0 12px;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.cat-group {
  margin-bottom: 10px;
  padding: 0 var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.cat-group > summary {
  padding: var(--sp-3) 0;
  font-size: var(--text-sm);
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
  padding-bottom: var(--sp-3);
}
.group-filter-banner {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--accent-24);
  border-radius: var(--ctl-radius);
  background: var(--accent-8);
  font-size: var(--text-sm);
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
.row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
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
  gap: var(--sp-3);
}
.rule-tabs :deep(.n-tabs-nav) {
  margin-bottom: 16px;
}
.hint {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.block-hint {
  padding: var(--sp-2) var(--sp-3);
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius);
  margin: 0;
}
.upload-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.file-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-xs);
  color: var(--ink-2);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.switch-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 8px;
}
.switch-row .row-label {
  font-size: var(--text-sm);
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
  gap: var(--sp-2);
  max-height: 52vh;
  overflow-y: auto;
}
.pick-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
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
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.pick-meta {
  flex: none;
  font-size: var(--text-xs);
}

@media (max-width: 899px) {
  .rule-card {
    flex-wrap: wrap;
    align-items: flex-start;
    padding: var(--sp-3) var(--sp-4);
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
  padding-top: var(--sp-4);
  border-top: 1px dashed var(--line);
}
/* JSON 字段页：每个字段用卡片分隔，双栏编辑器紧凑排布 */
.json-field-block {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  margin-bottom: 18px;
}
.json-field-block > .label {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--ink);
}
.grid-2-json {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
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
