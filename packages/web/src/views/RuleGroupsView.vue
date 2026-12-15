<script setup lang="ts">
/**
 * 规则组管理（F7）：新建 / 编辑 / 删除（detach|cascade）/ 批量启停 / 跳规则页过滤 / 默认参数 A 组 8 项。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { NColorPicker, NInput, NInputNumber, NModal, NSelect } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import { useRouter } from 'vue-router';
import PageHeader from '../components/PageHeader.vue';
import {
  createRuleGroup,
  deleteRuleGroup,
  fetchRuleGroups,
  gql,
  reorderRuleGroups,
  setGroupRulesEnabled,
  updateRuleGroup,
} from '../api';
import { t } from '../i18n';
import type { RuleGroup, RuleGroupInput } from '../types';

const router = useRouter();
const groups = ref<RuleGroup[]>([]);
const ruleCounts = ref<Record<string, number>>({});
const loading = ref(false);
const busyId = ref('');

const dialogOpen = ref(false);
const editingId = ref('');
const saving = ref(false);

const form = reactive({
  name: '',
  description: '',
  color: '',
  enabled: true,
  priority: 100,
  matchMethod: '*',
  action: 'mock',
  mockStatus: 200,
  delayMs: 0,
  scopeSiteIds: '',
  userGroupScope: '',
});

const deleteOpen = ref(false);
const deleteTarget = ref<RuleGroup | null>(null);
const deleteMode = ref<'detach' | 'cascade'>('cascade');

const METHODS = ['*', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const methodOptions = METHODS.map((m) => ({ label: m, value: m }));
const actionOptions = computed(() => ACTIONS.map((a) => ({ label: t(a.labelKey), value: a.value })));

const ACTIONS = [
  { value: 'mock', labelKey: 'rules.interceptAndReturn' },
  { value: 'rewrite', labelKey: 'rules.rewrite' },
  { value: 'passthrough', labelKey: 'rules.passthrough' },
  { value: 'drop', labelKey: 'rules.actionDrop' },
  { value: 'redirect', labelKey: 'rules.actionRedirect' },
  { value: 'block', labelKey: 'rules.actionBlock' },
];

const total = computed(() => groups.value.length);

function parseDefaults(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [list, allRules] = await Promise.all([
      fetchRuleGroups(),
      gql<{ rules: Array<{ id: string; ruleGroupId: string | null }> }>(`query { rules { id ruleGroupId } }`),
    ]);
    groups.value = [...list].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    const counts: Record<string, number> = {};
    for (const rule of allRules.rules) {
      if (rule.ruleGroupId) counts[rule.ruleGroupId] = (counts[rule.ruleGroupId] ?? 0) + 1;
    }
    ruleCounts.value = counts;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

/* ---------------- v0.10.3：规则组关闭拖动排序 ----------------
 * 原实现给每张卡片挂 draggable="true"，导致：
 *   1) 手机上整卡可拖，与「点卡片进编辑」抢手势；
 *   2) 拖到一半误触会把顺序写乱且没有撤销。
 * 现在改为「显式上下移」：每次只交换相邻两位，落库失败即回滚，
 * 语义明确、手机可点、不依赖指针拖拽。
 */
const movingId = ref<string | null>(null);

async function moveGroup(index: number, delta: -1 | 1): Promise<void> {
  const target = index + delta;
  if (target < 0 || target >= groups.value.length) return;
  if (movingId.value) return;
  const snapshot = groups.value.map((g) => ({ ...g }));
  const next = [...groups.value];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  movingId.value = moved.id;
  groups.value = next.map((g, i) => ({ ...g, priority: (i + 1) * 10 }));
  try {
    await reorderRuleGroups(next.map((g, i) => ({ id: g.id, priority: (i + 1) * 10 })));
  } catch (e) {
    groups.value = snapshot;
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    movingId.value = null;
  }
}

function resetDefaults(): void {
  form.enabled = true;
  form.priority = 100;
  form.matchMethod = '*';
  form.action = 'mock';
  form.mockStatus = 200;
  form.delayMs = 0;
  form.scopeSiteIds = '';
  form.userGroupScope = '';
}

function openCreate(): void {
  editingId.value = '';
  form.name = '';
  form.description = '';
  form.color = '';
  resetDefaults();
  dialogOpen.value = true;
}

function openEdit(group: RuleGroup): void {
  editingId.value = group.id;
  form.name = group.name;
  form.description = group.description || '';
  form.color = group.color || '';
  const d = parseDefaults(group.defaultParams);
  resetDefaults();
  if (typeof d.enabled === 'boolean') form.enabled = d.enabled;
  if (typeof d.priority === 'number') form.priority = d.priority;
  if (typeof d.matchMethod === 'string') form.matchMethod = d.matchMethod;
  if (typeof d.action === 'string') form.action = d.action;
  if (typeof d.mockStatus === 'number') form.mockStatus = d.mockStatus;
  if (typeof d.delayMs === 'number') form.delayMs = d.delayMs;
  if (Array.isArray(d.scopeSiteIds)) form.scopeSiteIds = d.scopeSiteIds.join(',');
  if (typeof d.userGroupScope === 'string') form.userGroupScope = d.userGroupScope;
  dialogOpen.value = true;
}

function buildInput(): RuleGroupInput {
  const scopeIds = form.scopeSiteIds
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    color: form.color.trim(),
    defaultParams: JSON.stringify({
      enabled: form.enabled,
      priority: Number(form.priority) || 100,
      matchMethod: form.matchMethod || '*',
      action: form.action || 'mock',
      mockStatus: Number(form.mockStatus) || 200,
      delayMs: Number(form.delayMs) || 0,
      scopeSiteIds: scopeIds,
      userGroupScope: form.userGroupScope.trim(),
    }),
  };
}

function validateInput(): boolean {
  if (!form.name.trim()) {
    ElMessage.warning(t('ruleGroups.nameRequired'));
    return false;
  }
  const color = form.color.trim();
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
    ElMessage.warning(t('ruleGroups.colorInvalid'));
    return false;
  }
  return true;
}

async function save(): Promise<void> {
  if (!validateInput()) return;
  saving.value = true;
  try {
    const input = buildInput();
    if (editingId.value) await updateRuleGroup(editingId.value, input);
    else await createRuleGroup(input);
    ElMessage.success(editingId.value ? t('ruleGroups.saved') : t('ruleGroups.created'));
    dialogOpen.value = false;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function toggleAll(group: RuleGroup, enabled: boolean): Promise<void> {
  busyId.value = group.id;
  try {
    const result = await setGroupRulesEnabled(group.id, enabled);
    ElMessage.success(
      enabled ? t('ruleGroups.enableDone', { n: result.count }) : t('ruleGroups.disableDone', { n: result.count }),
    );
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = '';
  }
}

function askDelete(group: RuleGroup): void {
  deleteTarget.value = group;
  deleteMode.value = 'cascade';
  deleteOpen.value = true;
}

async function confirmDelete(): Promise<void> {
  const group = deleteTarget.value;
  if (!group) return;
  busyId.value = group.id;
  try {
    await deleteRuleGroup(group.id, deleteMode.value);
    ElMessage.success(t('ruleGroups.deleted'));
    deleteOpen.value = false;
    deleteTarget.value = null;
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = '';
  }
}

function manageRules(group: RuleGroup): void {
  void router.push({ path: '/rules', query: { groupId: group.id } });
}

onMounted(load);
</script>

<template>
  <div>
    <PageHeader :title="t('ruleGroups.title')" :subtitle="t('ruleGroups.subtitle')">
      <template #actions>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ t('common.refresh') }}
        </button>
        <button class="btn btn--primary" @click="openCreate">{{ t('ruleGroups.new') }}</button>
      </template>
    </PageHeader>

    <p class="pill-line">{{ t('ruleGroups.total', { n: total }) }}</p>

    <div v-if="groups.length === 0 && !loading" class="card card--tight empty">{{ t('ruleGroups.empty') }}</div>

    <div class="groups">
      <article v-for="(group, i) in groups" :key="group.id" class="group-card">
        <div class="color-bar" :style="{ background: group.color || 'var(--line)' }"></div>
        <div class="group-head">
          <!-- v0.10.3：显式上下移替代整卡拖拽（手机可点、不抢手势） -->
          <span class="move-group">
            <button
              class="move-btn"
              type="button"
              :disabled="i === 0 || movingId !== null"
              :title="t('ruleGroups.moveUp')"
              :aria-label="t('ruleGroups.moveUp')"
              @click="moveGroup(i, -1)"
            >
              <LucideIcon name="chevron-up" :size="13" />
            </button>
            <button
              class="move-btn"
              type="button"
              :disabled="i === groups.length - 1 || movingId !== null"
              :title="t('ruleGroups.moveDown')"
              :aria-label="t('ruleGroups.moveDown')"
              @click="moveGroup(i, 1)"
            >
              <LucideIcon name="chevron-down" :size="13" />
            </button>
          </span>
          <span class="group-name ellipsis">{{ group.name }}</span>
          <span class="pill pill--mono">{{ t('ruleGroups.priorityShort', { n: group.priority ?? 0 }) }}</span>
          <span class="pill">{{ t('ruleGroups.ruleCount', { n: ruleCounts[group.id] ?? 0 }) }}</span>
        </div>
        <p v-if="group.description" class="group-desc">{{ group.description }}</p>
        <!-- F10.19：组内规则双口径统计（match / exec 求和） -->
        <div v-if="(group.matchCountSum ?? 0) > 0 || (group.execCountSum ?? 0) > 0" class="group-stats mono">
          <span class="pill pill--mono" :title="t('rules.statHint', { m: group.matchCountSum ?? 0, e: group.execCountSum ?? 0 })">
            {{ t('rules.statShort', { m: group.matchCountSum ?? 0, e: group.execCountSum ?? 0 }) }}
          </span>
        </div>
        <div class="group-meta mono">
          <span>{{ group.id }}</span>
          <span>{{ t('rules.ruleGroup') }}</span>
        </div>
        <div class="group-actions">
          <button class="btn btn--sm btn--primary" @click="manageRules(group)">{{ t('ruleGroups.manageRules') }}</button>
          <button class="btn btn--sm" :disabled="busyId === group.id" @click="toggleAll(group, true)">
            {{ t('ruleGroups.enableAll') }}
          </button>
          <button class="btn btn--sm" :disabled="busyId === group.id" @click="toggleAll(group, false)">
            {{ t('ruleGroups.disableAll') }}
          </button>
          <button class="btn btn--sm" @click="openEdit(group)">{{ t('common.edit') }}</button>
          <button class="btn btn--sm btn--danger" :disabled="busyId === group.id" @click="askDelete(group)">
            {{ t('ruleGroups.delete') }}
          </button>
        </div>
      </article>
    </div>

    <NModal
      :show="dialogOpen"
      preset="card"
      :title="editingId ? t('ruleGroups.editTitle') : t('ruleGroups.createTitle')"
      :style="{ width: 'min(560px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="dialogOpen = $event"
    >
      <div class="form">
        <div class="field">
          <div class="label">{{ t('ruleGroups.name') }}</div>
          <NInput v-model:value="form.name" />
        </div>
        <div class="field">
          <div class="label">{{ t('ruleGroups.description') }}</div>
          <NInput v-model:value="form.description" type="textarea" :rows="2" />
        </div>
        <div class="field">
          <div class="label">{{ t('ruleGroups.color') }}</div>
          <NColorPicker v-model:value="form.color" :modes="['hex']" :show-alpha="false" />
        </div>

        <div class="defaults">
          <div class="label">{{ t('ruleGroups.defaultParams') }}</div>
          <div class="hint">{{ t('ruleGroups.defaultsHint') }}</div>
          <div class="grid-2">
            <label class="check-line">
              <input v-model="form.enabled" type="checkbox" />
              {{ t('ruleGroups.defaultEnabled') }}
            </label>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultPriority') }}</div>
              <NInputNumber v-model:value="form.priority" :min="0" />
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultMatchMethod') }}</div>
              <NSelect v-model:value="form.matchMethod" :options="methodOptions" />
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultAction') }}</div>
              <NSelect v-model:value="form.action" :options="actionOptions" />
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultMockStatus') }}</div>
              <NInputNumber v-model:value="form.mockStatus" :min="100" :max="599" />
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultDelayMs') }}</div>
              <NInputNumber v-model:value="form.delayMs" :min="0" />
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultScopeSiteIds') }}</div>
              <NInput v-model:value="form.scopeSiteIds" clearable />
              <div class="hint">{{ t('ruleGroups.scopeIdsHint') }}</div>
            </div>
            <div class="field">
              <div class="label">{{ t('ruleGroups.defaultUserGroupScope') }}</div>
              <NInput v-model:value="form.userGroupScope" clearable />
            </div>
          </div>
        </div>
      </div>

      <template #footer>
        <button class="btn" @click="dialogOpen = false">{{ t('common.cancel') }}</button>
        <span class=" spacer"></span>
        <button class="btn btn--primary" :disabled="saving" @click="save">
          {{ saving ? t('common.loading') : t('ruleGroups.save') }}
        </button>
      </template>
    </NModal>

    <NModal
      :show="deleteOpen"
      preset="card"
      :title="t('ruleGroups.deleteTitle')"
      :style="{ width: 'min(440px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="deleteOpen = $event"
    >
      <p class="delete-text">
        {{ t('ruleGroups.deleteConfirm', { name: deleteTarget?.name ?? '', n: ruleCounts[deleteTarget?.id ?? ''] ?? 0 }) }}
      </p>
      <div class="modes">
        <label class="mode" :class="{ on: deleteMode === 'cascade' }">
          <input v-model="deleteMode" type="radio" value="cascade" />
          {{ t('ruleGroups.deleteCascade') }}
        </label>
        <label class="mode" :class="{ on: deleteMode === 'detach' }">
          <input v-model="deleteMode" type="radio" value="detach" />
          {{ t('ruleGroups.deleteDetach') }}
        </label>
      </div>
      <template #footer>
        <button class="btn" @click="deleteOpen = false">{{ t('common.cancel') }}</button>
        <button class="btn btn--danger" @click="confirmDelete">{{ t('ruleGroups.delete') }}</button>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.pill-line {
  margin: 0 0 12px;
}
.groups {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.group-card {
  position: relative;
  overflow: hidden;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.color-bar {
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
}
.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
}
/* v0.10.3：规则组排序改为显式上下移，去掉拖拽态样式 */
.move-group {
  flex: none;
  display: inline-flex;
  flex-direction: column;
  gap: 1px;
}
.move-btn {
  display: grid;
  place-items: center;
  width: 22px;
  height: 15px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
  -webkit-tap-highlight-color: transparent;
}
.move-btn:hover:not(:disabled) {
  color: var(--accent);
  border-color: var(--accent-24);
}
.move-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.group-stats {
  margin-top: 6px;
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.group-name {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--ink);
}
.group-desc {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.group-meta {
  display: flex;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 6px;
  font-size: var(--text-2xs);
  color: var(--muted);
}
.group-actions {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}
.form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.field {
  min-width: 0;
}
.label {
  margin-bottom: 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.hint {
  margin: 5px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.defaults {
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-3);
  margin-top: 10px;
}
.check-line {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.check-line input {
  accent-color: var(--accent);
}
.delete-text {
  margin: 0 0 12px;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--ink-2);
}
.modes {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.mode {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}
.mode.on {
  border-color: var(--accent-40);
  background: var(--accent-8);
}
.mode input {
  accent-color: var(--accent);
}
.spacer {
  flex: 1;
}
.empty {
  padding: var(--sp-6);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
.spin {
  animation: rg-spin 0.9s linear infinite;
}
@keyframes rg-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 560px) {
  .grid-2 {
    grid-template-columns: 1fr;
  }
}
</style>
