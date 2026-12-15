<script setup lang="ts">
/**
 * 流量筛选条（v0.11.7）
 *
 * - 条件模型不变：一组 { field, value } 胶囊，由父组件持有并落库查询；
 * - 时间范围从页面顶部搬进弹窗（原来单独占一行，筛选器里却选不到时间）；
 * - 新增筛选字段：来源 IP / 站点 / 流量 ID（配合详情页复制 ID 直接回查）；
 * - 修掉「已添加 {n} 个条件」占位符没被替换的问题（t() 必须传 vars）。
 */
import { computed, nextTick, ref } from 'vue';
import { NModal } from 'naive-ui';
import LucideIcon from '../LucideIcon.vue';
import { t } from '../../i18n';
// 类型与常量放在同目录的 traffic-filter.ts（<script setup> 不允许 export）
import { RANGE_OPTIONS, type FilterCond, type FilterField, type RangeKey } from './traffic-filter';

const props = defineProps<{
  /** 搜索框内容（默认按路径匹配） */
  keyword: string;
  /** 已生效的条件胶囊 */
  conds: FilterCond[];
  /** 用户下拉候选（远程搜索） */
  userOptions: string[];
  loadingUsers: boolean;
  /** 规则下拉候选 */
  ruleOptions: Array<{ id: string; name: string }>;
  /** 当前结果总数，用于按钮旁的轻提示 */
  total: number;
  /** v0.11.7：时间范围（弹窗内选择） */
  range: RangeKey;
  /** custom 范围下的起止时间（datetime-local 文本） */
  customFrom: string;
  customTo: string;
}>();

const emit = defineEmits<{
  (e: 'update:keyword', v: string): void;
  (e: 'update:conds', v: FilterCond[]): void;
  (e: 'update:range', v: RangeKey): void;
  (e: 'update:customFrom', v: string): void;
  (e: 'update:customTo', v: string): void;
  (e: 'search'): void;
  (e: 'reset'): void;
  (e: 'search-users', q: string): void;
}>();

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
const KINDS: Array<{ value: string; labelKey: string }> = [
  { value: 'api', labelKey: 'traffic.kind.api' },
  { value: 'auth', labelKey: 'traffic.kind.auth' },
  { value: 'log', labelKey: 'traffic.kind.log' },
];
const BANNED: Array<{ value: string; labelKey: string }> = [
  { value: 'only', labelKey: 'traffic.bannedFilterOnly' },
  { value: 'all', labelKey: 'traffic.bannedFilterAll' },
  { value: 'hide', labelKey: 'traffic.bannedFilterHide' },
];

const FIELD_LABELS: Record<FilterField, string> = {
  path: 'traffic.fieldPath',
  status: 'traffic.fieldStatus',
  method: 'traffic.fieldMethod',
  kind: 'traffic.fieldKind',
  userName: 'traffic.fieldUser',
  deviceId: 'traffic.fieldDevice',
  hitRuleId: 'traffic.fieldRule',
  clientIp: 'traffic.fieldClientIp',
  siteName: 'traffic.fieldSite',
  id: 'traffic.fieldId',
  banned: 'traffic.fieldBanned',
};
const ALL_FIELDS = Object.keys(FIELD_LABELS) as FilterField[];

const searchInput = ref<HTMLInputElement | null>(null);
const valueInput = ref<HTMLInputElement | null>(null);

/** 弹窗开关 */
const dialogOpen = ref(false);
/** 弹窗内的草稿条件：点「应用」才回写父组件，取消不影响列表 */
const draft = ref<FilterCond[]>([]);
/** 弹窗内的草稿时间范围 */
const draftRange = ref<RangeKey>('all');
const draftFrom = ref('');
const draftTo = ref('');
/** 正在编辑的字段（null = 还没选字段，显示字段网格） */
const picking = ref<FilterField | null>(null);
const draftValue = ref('');
const draftMulti = ref<string[]>([]);

/** 已用过的字段不再出现在可选网格里（同一字段只保留一个条件） */
const usedFields = computed(() => new Set(draft.value.map((c) => c.field)));

function fieldLabel(f: FilterField): string {
  return t(FIELD_LABELS[f]);
}

function condText(c: FilterCond): string {
  if (c.field === 'kind') return t(KINDS.find((k) => k.value === c.value)?.labelKey ?? 'traffic.all');
  if (c.field === 'banned') return t(BANNED.find((b) => b.value === c.value)?.labelKey ?? 'traffic.fieldBanned');
  if (c.field === 'hitRuleId') return props.ruleOptions.find((r) => r.id === c.value)?.name ?? c.value;
  return c.value;
}

function isText(f: FilterField): boolean {
  return f === 'path' || f === 'status' || f === 'deviceId' || f === 'clientIp' || f === 'siteName' || f === 'id';
}

function textPlaceholder(f: FilterField): string {
  if (f === 'path') return t('traffic.pathContains');
  if (f === 'status') return t('traffic.statusHint');
  if (f === 'clientIp') return t('traffic.clientIpHint');
  if (f === 'siteName') return t('traffic.siteHint');
  if (f === 'id') return t('traffic.idHint');
  return t('traffic.fieldDevice');
}

function rangeLabel(key: RangeKey): string {
  return t(RANGE_OPTIONS.find((r) => r.key === key)?.labelKey ?? 'traffic.rangeAll');
}

/** 当前生效的时间范围文案（胶囊展示用） */
const currentRangeLabel = computed(() => {
  if (props.range !== 'custom') return rangeLabel(props.range);
  const from = props.customFrom ? props.customFrom.replace('T', ' ') : '…';
  const to = props.customTo ? props.customTo.replace('T', ' ') : '…';
  return `${from} → ${to}`;
});

function openDialog(): void {
  draft.value = props.conds.map((c) => ({ ...c }));
  draftRange.value = props.range;
  draftFrom.value = props.customFrom;
  draftTo.value = props.customTo;
  picking.value = null;
  draftValue.value = '';
  draftMulti.value = [];
  dialogOpen.value = true;
}

function chooseField(f: FilterField): void {
  if (usedFields.value.has(f)) return;
  picking.value = f;
  draftValue.value = '';
  draftMulti.value = [];
  if (f === 'userName') emit('search-users', '');
  nextTick(() => valueInput.value?.focus());
}

/** 点已有条件 → 回到该字段的编辑态（先移除旧值，确认时再写回） */
function editCond(c: FilterCond): void {
  picking.value = c.field;
  draftValue.value = c.field === 'userName' ? '' : c.value;
  draftMulti.value = c.field === 'userName' ? [c.value] : [];
  draft.value = draft.value.filter((x) => x.field !== c.field);
  nextTick(() => valueInput.value?.focus());
}

function commitPicking(): void {
  const f = picking.value;
  if (!f) return;
  const values = f === 'userName' ? draftMulti.value : [draftValue.value.trim()].filter(Boolean);
  if (values.length === 0) return;
  draft.value = draft.value.filter((c) => c.field !== f);
  for (const v of values) draft.value.push({ field: f, value: v });
  picking.value = null;
  draftValue.value = '';
  draftMulti.value = [];
}

function removeDraft(idx: number): void {
  draft.value.splice(idx, 1);
}

function clearDraft(): void {
  draft.value = [];
  picking.value = null;
}

function apply(): void {
  emit('update:conds', draft.value.map((c) => ({ ...c })));
  emit('update:range', draftRange.value);
  emit('update:customFrom', draftFrom.value);
  emit('update:customTo', draftTo.value);
  dialogOpen.value = false;
  emit('search');
}

function cancel(): void {
  dialogOpen.value = false;
}

function resetAll(): void {
  dialogOpen.value = false;
  emit('reset');
}

defineExpose({
  focusSearch: () => searchInput.value?.focus(),
});
</script>

<template>
  <div class="fbar">
    <!-- 第一行：搜索框 + 筛选（弹窗）+ 查询 -->
    <div class="fbar-main">
      <div class="fbar-search">
        <LucideIcon name="search" :size="15" class="fbar-search-ico" />
        <input
          ref="searchInput"
          :value="keyword"
          class="fbar-input"
          type="search"
          :placeholder="t('traffic.searchPathPlaceholder')"
          @input="emit('update:keyword', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <button
          v-if="keyword"
          class="fbar-clear"
          type="button"
          :title="t('common.reset')"
          @click="emit('update:keyword', ''); emit('search')"
        >
          <LucideIcon name="x" :size="13" />
        </button>
      </div>

      <button class="btn fbar-add" type="button" :class="{ on: conds.length > 0 || range !== 'all' }" @click="openDialog">
        <LucideIcon name="filter" :size="14" />
        <span class="fbar-add-text">{{ t('traffic.filters') }}</span>
        <span v-if="conds.length" class="fbar-count">{{ conds.length }}</span>
      </button>

      <button class="btn btn--primary fbar-go" type="button" @click="emit('search')">
        <LucideIcon name="search" :size="14" />
        <span>{{ t('traffic.query') }}</span>
      </button>

      <button
        v-if="conds.length || keyword || range !== 'all'"
        class="btn fbar-reset"
        type="button"
        :title="t('common.reset')"
        @click="resetAll"
      >
        <LucideIcon name="rotate-ccw" :size="14" />
      </button>
    </div>

    <!-- 第二行：时间范围胶囊 + 已生效条件胶囊（点击进弹窗改） -->
    <div class="fbar-chips">
      <button class="fchip fchip--range" type="button" :title="t('traffic.editFilter')" @click="openDialog">
        <LucideIcon name="clock" :size="12" />
        <span class="fchip-label">{{ t('traffic.range') }}</span>
        <span class="fchip-value">{{ currentRangeLabel }}</span>
      </button>
      <button
        v-for="(c, i) in conds"
        :key="`${c.field}-${c.value}-${i}`"
        class="fchip"
        type="button"
        :title="t('traffic.editFilter')"
        @click="openDialog"
      >
        <span class="fchip-label">{{ fieldLabel(c.field) }}</span>
        <span class="fchip-value">{{ condText(c) }}</span>
        <span
          class="fchip-x"
          role="button"
          :aria-label="t('common.delete')"
          @click.stop="emit('update:conds', conds.filter((_, idx) => idx !== i)); emit('search')"
        >
          <LucideIcon name="x" :size="11" />
        </span>
      </button>
    </div>

    <!-- 筛选弹窗：窄屏也完整可见 -->
    <NModal
      :show="dialogOpen"
      preset="card"
      :title="t('traffic.filterTitle')"
      :style="{ width: '560px', maxWidth: '94vw' }"
      class="filter-dialog"
      :bordered="false"
      :mask-closable="true"
      @update:show="(v: boolean) => { dialogOpen = v; if (!v) picking = null; }"
    >
      <div class="fdlg">
        <!-- 时间范围（v0.11.7：从页面顶部搬进来） -->
        <div class="fdlg-block">
          <div class="fdlg-head">
            <span class="fdlg-title">{{ t('traffic.range') }}</span>
            <span class="fdlg-note">{{ t('traffic.range30dNote') }}</span>
          </div>
          <div class="fdlg-fields">
            <button
              v-for="r in RANGE_OPTIONS"
              :key="r.key"
              class="fdlg-field"
              type="button"
              :class="{ on: draftRange === r.key }"
              @click="draftRange = r.key"
            >
              {{ t(r.labelKey) }}
            </button>
          </div>
          <div v-if="draftRange === 'custom'" class="fdlg-custom">
            <label class="fdlg-custom-item">
              <span class="fdlg-custom-label">{{ t('traffic.rangeFrom') }}</span>
              <input v-model="draftFrom" type="datetime-local" class="fdlg-input" />
            </label>
            <label class="fdlg-custom-item">
              <span class="fdlg-custom-label">{{ t('traffic.rangeTo') }}</span>
              <input v-model="draftTo" type="datetime-local" class="fdlg-input" />
            </label>
          </div>
        </div>

        <!-- 已添加条件 -->
        <div class="fdlg-block">
          <div class="fdlg-head">
            <span class="fdlg-title">{{ t('traffic.filterApplied', { n: draft.length }) }}</span>
            <button v-if="draft.length" class="fdlg-clear" type="button" @click="clearDraft">
              {{ t('common.clear') }}
            </button>
          </div>
          <p v-if="draft.length === 0" class="fdlg-empty">{{ t('traffic.noConditions') }}</p>
          <div v-else class="fdlg-conds">
            <span v-for="(c, i) in draft" :key="`${c.field}-${c.value}-${i}`" class="fchip fchip--draft">
              <button class="fchip-main" type="button" :title="t('traffic.editFilter')" @click="editCond(c)">
                <span class="fchip-label">{{ fieldLabel(c.field) }}</span>
                <span class="fchip-value">{{ condText(c) }}</span>
              </button>
              <span class="fchip-x" role="button" :aria-label="t('common.delete')" @click="removeDraft(i)">
                <LucideIcon name="x" :size="11" />
              </span>
            </span>
          </div>
        </div>

        <!-- 字段选择 -->
        <div class="fdlg-block">
          <div class="fdlg-head">
            <span class="fdlg-title">{{ t('traffic.addFilter') }}</span>
          </div>
          <div class="fdlg-fields">
            <button
              v-for="f in ALL_FIELDS"
              :key="f"
              class="fdlg-field"
              type="button"
              :class="{ on: picking === f, used: usedFields.has(f) }"
              :disabled="usedFields.has(f)"
              @click="chooseField(f)"
            >
              {{ fieldLabel(f) }}
            </button>
          </div>
        </div>

        <!-- 取值编辑 -->
        <div v-if="picking" class="fdlg-block fdlg-value">
          <div class="fdlg-head">
            <span class="fdlg-title">{{ fieldLabel(picking) }}</span>
          </div>

          <!-- 自由文本 -->
          <div v-if="isText(picking)" class="fdlg-text">
            <input
              ref="valueInput"
              v-model="draftValue"
              class="fdlg-input"
              :placeholder="textPlaceholder(picking)"
              @keyup.enter="commitPicking"
            />
            <button class="btn btn--primary" type="button" :disabled="!draftValue.trim()" @click="commitPicking">
              {{ t('common.add') }}
            </button>
          </div>

          <!-- 枚举 -->
          <div v-else-if="picking === 'method' || picking === 'kind' || picking === 'banned'" class="fdlg-enums">
            <button
              v-for="m in picking === 'method' ? METHODS : []"
              :key="m"
              class="fdlg-enum"
              :class="{ on: draftValue === m }"
              type="button"
              @click="draftValue = m"
            >
              {{ m }}
            </button>
            <button
              v-for="k in picking === 'kind' ? KINDS : picking === 'banned' ? BANNED : []"
              :key="k.value"
              class="fdlg-enum"
              :class="{ on: draftValue === k.value }"
              type="button"
              @click="draftValue = k.value"
            >
              {{ t(k.labelKey) }}
            </button>
            <button class="btn btn--primary fdlg-enum-add" type="button" :disabled="!draftValue" @click="commitPicking">
              {{ t('common.add') }}
            </button>
          </div>

          <!-- 规则 -->
          <div v-else-if="picking === 'hitRuleId'" class="fdlg-list-wrap">
            <input ref="valueInput" v-model="draftValue" class="fdlg-input" :placeholder="t('traffic.filterByRule')" />
            <div class="fdlg-list">
              <button
                v-for="r in ruleOptions.filter((r) => !draftValue || r.name.toLowerCase().includes(draftValue.toLowerCase()))"
                :key="r.id"
                class="fdlg-item"
                :class="{ on: draftValue === r.id }"
                type="button"
                @click="draftValue = r.id"
              >
                <span class="ellipsis">{{ r.name }}</span>
              </button>
            </div>
            <button class="btn btn--primary" type="button" :disabled="!draftValue" @click="commitPicking">
              {{ t('common.add') }}
            </button>
          </div>

          <!-- 用户（远程搜索多选） -->
          <div v-else class="fdlg-list-wrap">
            <input
              ref="valueInput"
              v-model="draftValue"
              class="fdlg-input"
              :placeholder="t('traffic.filterUser')"
              @input="emit('search-users', draftValue)"
            />
            <div class="fdlg-list">
              <span v-if="loadingUsers" class="muted fdlg-hint">{{ t('common.loading') }}</span>
              <button
                v-for="u in userOptions"
                :key="u"
                class="fdlg-item"
                :class="{ on: draftMulti.includes(u) }"
                type="button"
                @click="draftMulti.includes(u) ? (draftMulti = draftMulti.filter((x) => x !== u)) : draftMulti.push(u)"
              >
                <span class="ellipsis">{{ u }}</span>
              </button>
            </div>
            <button class="btn btn--primary" type="button" :disabled="draftMulti.length === 0" @click="commitPicking">
              {{ t('common.add') }}
            </button>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="fdlg-footer">
          <button class="btn" type="button" @click="resetAll">{{ t('common.reset') }}</button>
          <div class="fdlg-footer-right">
            <button class="btn" type="button" @click="cancel">{{ t('common.cancel') }}</button>
            <button class="btn btn--primary" type="button" @click="apply">{{ t('common.apply') }}</button>
          </div>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.fbar {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  margin-bottom: 14px;
}
.fbar-main {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.fbar-search {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 260px;
  min-width: 0;
  height: var(--ctl-h);
  padding: 0 var(--ctl-inset-x);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  transition: border-color 0.18s;
}
.fbar-search:focus-within {
  border-color: var(--accent);
}
.fbar-search-ico {
  flex: none;
  color: var(--muted);
  margin-right: 7px;
}
.fbar-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  font-family: inherit;
  font-size: var(--text-md);
  color: var(--ink);
}
.fbar-input::placeholder {
  color: var(--muted);
}
.fbar-input::-webkit-search-cancel-button {
  display: none;
}
.fbar-clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: 0;
  border-radius: 50%;
  background: var(--line);
  color: var(--ink-2);
  cursor: pointer;
}
.fbar-clear:hover {
  background: var(--muted);
  color: #fff;
}
.fbar-add {
  flex: none;
}
.fbar-add.on {
  border-color: var(--accent-24);
  color: var(--accent);
  background: var(--accent-8);
}
.fbar-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 var(--sp-1);
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  font-size: var(--text-2xs);
  font-weight: 700;
}
.fbar-go,
.fbar-reset {
  flex: none;
}

.fbar-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.fchip {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  height: 28px;
  padding: 0 var(--sp-2) 0 var(--sp-2);
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
  max-width: 100%;
}
.fchip:hover {
  border-color: var(--hover-line-strong);
  background: var(--hover-bg);
}
.fchip--range {
  padding-left: var(--sp-2);
  border-style: dashed;
}
.fchip-label {
  color: var(--muted);
  font-size: var(--text-xs);
}
.fchip-value {
  font-weight: 600;
  color: var(--ink);
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fchip-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  color: var(--muted);
}
.fchip-x:hover {
  background: var(--line);
  color: var(--ink);
}

/* ---------------- 弹窗内容 ---------------- */
.fdlg {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.fdlg-block {
  min-width: 0;
}
.fdlg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  margin-bottom: 8px;
}
.fdlg-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.02em;
}
.fdlg-note {
  font-size: var(--text-xs);
  color: var(--muted);
}
.fdlg-clear {
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: var(--text-xs);
  cursor: pointer;
  padding: 0;
}
.fdlg-empty {
  margin: 0;
  padding: var(--sp-4);
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
.fdlg-conds {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.fchip--draft {
  cursor: default;
  padding-left: var(--sp-1);
}
.fchip-main {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  border: 0;
  background: transparent;
  padding: 0 0 0 var(--sp-1);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}
.fdlg-fields {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.fdlg-field {
  height: var(--ctl-h-sm);
  padding: 0 var(--ctl-pad-x-sm);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}
.fdlg-field:hover:not(:disabled) {
  border-color: var(--accent-24);
  color: var(--accent);
}
.fdlg-field.on {
  border-color: var(--accent);
  background: var(--accent-8);
  color: var(--accent);
  font-weight: 600;
}
.fdlg-field.used,
.fdlg-field:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.fdlg-custom {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-top: 8px;
}
.fdlg-custom-item {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  flex: 1 1 200px;
  min-width: 0;
}
.fdlg-custom-label {
  font-size: var(--text-xs);
  color: var(--muted);
}
.fdlg-value {
  padding: var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.fdlg-text {
  display: flex;
  gap: var(--sp-2);
}
.fdlg-input {
  flex: 1;
  min-width: 0;
  height: var(--ctl-h);
  padding: 0 var(--ctl-inset-x);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink);
  outline: 0;
}
.fdlg-input:focus {
  border-color: var(--accent);
}
.fdlg-enums {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.fdlg-enum {
  height: var(--ctl-h-sm);
  padding: 0 var(--ctl-pad-x-sm);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}
.fdlg-enum.on {
  border-color: var(--accent);
  background: var(--accent-8);
  color: var(--accent);
  font-weight: 600;
}
.fdlg-enum-add {
  height: var(--ctl-h-sm);
  margin-left: auto;
}
.fdlg-list-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.fdlg-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 180px;
  overflow: auto;
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
  padding: var(--sp-1);
}
.fdlg-item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 30px;
  padding: 0 var(--sp-2);
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
}
.fdlg-item:hover {
  background: var(--hover-bg);
}
.fdlg-item.on {
  background: var(--accent-8);
  color: var(--accent);
}
.fdlg-hint {
  padding: var(--sp-2);
  font-size: var(--text-sm);
}
.fdlg-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.fdlg-footer-right {
  display: flex;
  gap: var(--sp-2);
}
@media (max-width: 560px) {
  .fbar-go span,
  .fbar-add-text {
    display: none;
  }
  .fbar-go,
  .fbar-add {
    width: 38px;
    padding: 0;
  }
  .fdlg-text {
    flex-direction: column;
  }
  .fdlg-footer {
    flex-direction: column-reverse;
    align-items: stretch;
  }
  .fdlg-footer-right {
    justify-content: flex-end;
  }
}
</style>

<style>
/* 弹窗本体：窄屏留边，避免 560px 固定宽在手机上溢出（Naive NModal card） */
.filter-dialog {
  max-width: 94vw;
}
.filter-dialog .n-card__content {
  padding-top: var(--sp-2);
}
</style>
