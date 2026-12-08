<script setup lang="ts">
/**
 * 流量筛选条（v0.10.1 简化）
 *
 * 设计口径：**不再平铺一堆控件**。整条只有三样东西——
 *   1. 一个搜索框（默认搜路径，可直接敲关键字回车查询）
 *   2. 一个「添加筛选器」按钮（弹出字段菜单，选字段 → 选值 → 变成胶囊）
 *   3. 一个「查询」按钮
 * 已添加的条件全部以胶囊形式横向排列，胶囊点主体可改值、点 ✕ 删除。
 *
 * 桌面与手机共用同一份组件与同一份条件模型，不再维护两套 UI（这正是之前
 * 两端行为漂移的根因）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import LucideIcon from '../LucideIcon.vue';
import { t } from '../../i18n';

/** 支持的筛选字段（key 与 TrafficFilter 的落库口径一一对应） */
export type FilterField =
  | 'path'
  | 'status'
  | 'method'
  | 'kind'
  | 'userName'
  | 'deviceId'
  | 'hitRuleId'
  | 'banned';

export interface FilterCond {
  field: FilterField;
  /** 状态码等文本输入用 string；banned 用 '' / only / all */
  value: string;
}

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
}>();

const emit = defineEmits<{
  (e: 'update:keyword', v: string): void;
  (e: 'update:conds', v: FilterCond[]): void;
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
];

const FIELD_LABELS: Record<FilterField, string> = {
  path: 'traffic.fieldPath',
  status: 'traffic.fieldStatus',
  method: 'traffic.fieldMethod',
  kind: 'traffic.fieldKind',
  userName: 'traffic.fieldUser',
  deviceId: 'traffic.fieldDevice',
  hitRuleId: 'traffic.fieldRule',
  banned: 'traffic.fieldBanned',
};
const ALL_FIELDS = Object.keys(FIELD_LABELS) as FilterField[];

/** 弹层状态：menu=选字段，value=选值 */
const open = ref(false);
const stage = ref<'menu' | 'value'>('menu');
const picking = ref<FilterField>('status');
const draftValue = ref('');
const draftMulti = ref<string[]>([]);
const root = ref<HTMLElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const valueInput = ref<HTMLInputElement | null>(null);

/** 已用过的字段不再重复出现在菜单里（同字段多值走 userNames 之外的单一值模型） */
const usedFields = computed(() => new Set(props.conds.map((c) => c.field)));
const availableFields = computed(() => ALL_FIELDS.filter((f) => !usedFields.value.has(f)));

function fieldLabel(f: FilterField): string {
  return t(FIELD_LABELS[f]);
}

function condText(c: FilterCond): string {
  if (c.field === 'kind') return t(KINDS.find((k) => k.value === c.value)?.labelKey ?? 'traffic.all');
  if (c.field === 'banned') return t(BANNED.find((b) => b.value === c.value)?.labelKey ?? 'traffic.fieldBanned');
  if (c.field === 'hitRuleId') return props.ruleOptions.find((r) => r.id === c.value)?.name ?? c.value;
  return c.value;
}

function openMenu(): void {
  if (open.value) {
    open.value = false;
    return;
  }
  stage.value = 'menu';
  open.value = true;
}

function chooseField(f: FilterField): void {
  picking.value = f;
  stage.value = 'value';
  draftValue.value = '';
  draftMulti.value = [];
  if (f === 'userName') emit('search-users', '');
  nextTick(() => valueInput.value?.focus());
}

/** 字段是否走自由文本输入（其余为枚举选择） */
function isText(f: FilterField): boolean {
  return f === 'path' || f === 'status' || f === 'deviceId';
}

function commit(): void {
  const f = picking.value;
  const values = f === 'userName' ? draftMulti.value : [draftValue.value.trim()].filter(Boolean);
  if (values.length === 0) {
    open.value = false;
    return;
  }
  const next = props.conds.filter((c) => c.field !== f);
  for (const v of values) next.push({ field: f, value: v });
  emit('update:conds', next);
  open.value = false;
  emit('search');
}

function removeCond(idx: number): void {
  const next = props.conds.slice();
  next.splice(idx, 1);
  emit('update:conds', next);
  emit('search');
}

/** 点胶囊主体：重新编辑该字段 */
function editCond(idx: number): void {
  const c = props.conds[idx];
  if (!c) return;
  picking.value = c.field;
  stage.value = 'value';
  draftValue.value = c.value;
  draftMulti.value = c.field === 'userName' ? [c.value] : [];
  open.value = true;
  nextTick(() => valueInput.value?.focus());
}

function onDocClick(e: MouseEvent): void {
  if (!open.value) return;
  const el = e.target as Node;
  if (root.value && !root.value.contains(el)) open.value = false;
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value) open.value = false;
}
onMounted(() => {
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onKey);
});

defineExpose({
  focusSearch: () => searchInput.value?.focus(),
});
</script>

<template>
  <div ref="root" class="fbar">
    <!-- 第一行：搜索框 + 添加筛选器 + 查询 -->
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
        <button v-if="keyword" class="fbar-clear" type="button" :title="t('common.reset')" @click="emit('update:keyword', ''); emit('search')">
          <LucideIcon name="x" :size="13" />
        </button>
      </div>

      <div class="fbar-add-wrap">
        <button
          class="btn fbar-add"
          type="button"
          :class="{ on: open }"
          :disabled="availableFields.length === 0 && !open"
          @click.stop="openMenu"
        >
          <LucideIcon name="plus" :size="14" />
          <span class="fbar-add-text">{{ t('traffic.addFilter') }}</span>
          <span v-if="conds.length" class="fbar-count">{{ conds.length }}</span>
        </button>

        <!-- 字段菜单 / 取值面板 -->
        <div v-if="open" class="fbar-pop" @click.stop>
          <template v-if="stage === 'menu'">
            <div class="fbar-pop-head">{{ t('traffic.chooseField') }}</div>
            <div class="fbar-menu">
              <button v-for="f in availableFields" :key="f" class="fbar-menu-item" type="button" @click="chooseField(f)">
                <span>{{ fieldLabel(f) }}</span>
                <LucideIcon name="chevron-right" :size="13" class="muted" />
              </button>
              <div v-if="availableFields.length === 0" class="fbar-menu-empty">{{ t('traffic.allFieldsUsed') }}</div>
            </div>
          </template>

          <template v-else>
            <div class="fbar-pop-head">
              <button class="fbar-back" type="button" @click="stage = 'menu'">
                <LucideIcon name="chevron-left" :size="13" />
              </button>
              {{ fieldLabel(picking) }}
            </div>

            <!-- 自由文本字段 -->
            <div v-if="isText(picking)" class="fbar-pop-body">
              <input
                ref="valueInput"
                v-model="draftValue"
                class="fbar-value-input"
                :placeholder="picking === 'path' ? t('traffic.pathContains') : picking === 'status' ? t('traffic.statusHint') : t('traffic.fieldDevice')"
                @keyup.enter="commit"
              />
              <div v-if="picking === 'status'" class="fbar-pop-hint">{{ t('traffic.statusHint') }}</div>
              <button class="btn btn--primary fbar-confirm" type="button" @click="commit">{{ t('common.confirm') }}</button>
            </div>

            <!-- 枚举字段 -->
            <div v-else-if="picking === 'method' || picking === 'kind' || picking === 'banned'" class="fbar-pop-body">
              <div class="fbar-choices">
                <button
                  v-for="m in picking === 'method' ? METHODS : []"
                  :key="m"
                  class="fbar-choice"
                  :class="{ on: draftValue === m }"
                  type="button"
                  @click="draftValue = m"
                >
                  {{ m }}
                </button>
                <button
                  v-for="k in picking === 'kind' ? KINDS : picking === 'banned' ? BANNED : []"
                  :key="k.value"
                  class="fbar-choice"
                  :class="{ on: draftValue === k.value }"
                  type="button"
                  @click="draftValue = k.value"
                >
                  {{ t(k.labelKey) }}
                </button>
              </div>
              <button class="btn btn--primary fbar-confirm" type="button" :disabled="!draftValue" @click="commit">
                {{ t('common.confirm') }}
              </button>
            </div>

            <!-- 规则：可搜索列表 -->
            <div v-else-if="picking === 'hitRuleId'" class="fbar-pop-body">
              <input ref="valueInput" v-model="draftValue" class="fbar-value-input" :placeholder="t('traffic.filterByRule')" />
              <div class="fbar-choices fbar-choices--list">
                <button
                  v-for="r in ruleOptions.filter((r) => !draftValue || r.name.toLowerCase().includes(draftValue.toLowerCase()))"
                  :key="r.id"
                  class="fbar-choice fbar-choice--wide"
                  :class="{ on: draftValue === r.id }"
                  type="button"
                  @click="draftValue = r.id"
                >
                  <span class="ellipsis">{{ r.name }}</span>
                </button>
              </div>
              <button class="btn btn--primary fbar-confirm" type="button" :disabled="!draftValue" @click="commit">
                {{ t('common.confirm') }}
              </button>
            </div>

            <!-- 用户：远程搜索多选 -->
            <div v-else class="fbar-pop-body">
              <input
                ref="valueInput"
                v-model="draftValue"
                class="fbar-value-input"
                :placeholder="t('traffic.filterUser')"
                @input="emit('search-users', draftValue)"
              />
              <div class="fbar-choices fbar-choices--list">
                <span v-if="loadingUsers" class="muted fbar-pop-hint">{{ t('common.loading') }}</span>
                <button
                  v-for="u in userOptions"
                  :key="u"
                  class="fbar-choice fbar-choice--wide"
                  :class="{ on: draftMulti.includes(u) }"
                  type="button"
                  @click="draftMulti.includes(u) ? draftMulti = draftMulti.filter((x) => x !== u) : draftMulti.push(u)"
                >
                  <span class="ellipsis">{{ u }}</span>
                </button>
              </div>
              <button class="btn btn--primary fbar-confirm" type="button" :disabled="draftMulti.length === 0" @click="commit">
                {{ t('common.confirm') }}
              </button>
            </div>
          </template>
        </div>
      </div>

      <button class="btn btn--primary fbar-go" type="button" @click="emit('search')">
        <LucideIcon name="search" :size="14" />
        <span>{{ t('traffic.query') }}</span>
      </button>

      <button v-if="conds.length || keyword" class="btn fbar-reset" type="button" :title="t('common.reset')" @click="emit('reset')">
        <LucideIcon name="rotate-ccw" :size="14" />
      </button>
    </div>

    <!-- 第二行：条件胶囊 -->
    <div v-if="conds.length" class="fbar-chips">
      <button
        v-for="(c, i) in conds"
        :key="`${c.field}-${c.value}-${i}`"
        class="fchip"
        type="button"
        :title="t('traffic.editFilter')"
        @click="editCond(i)"
      >
        <span class="fchip-label">{{ fieldLabel(c.field) }}</span>
        <span class="fchip-value">{{ condText(c) }}</span>
        <span class="fchip-x" role="button" :aria-label="t('common.delete')" @click.stop="removeCond(i)">
          <LucideIcon name="x" :size="11" />
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.fbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 14px;
}
.fbar-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.fbar-search {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 260px;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  transition: border-color 0.18s;
}
.fbar-search:focus-within {
  border-color: var(--accent, #409eff);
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
  font-size: 13px;
  color: var(--text-1);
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

.fbar-add-wrap {
  position: relative;
  flex: none;
}
.fbar-add.on {
  border-color: var(--accent, #409eff);
  color: var(--accent, #409eff);
}
.fbar-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  margin-left: 2px;
  border-radius: 999px;
  background: var(--accent, #409eff);
  color: #fff;
  font-size: 10px;
  font-weight: 600;
}

.fbar-go {
  flex: none;
}

.fbar-pop {
  position: absolute;
  z-index: 60;
  top: calc(100% + 6px);
  left: 0;
  width: 268px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: 0 12px 32px rgb(0 0 0 / 14%);
}
.fbar-pop-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px 8px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--muted);
}
.fbar-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--ink-2);
  cursor: pointer;
}
.fbar-back:hover {
  background: var(--line);
}
.fbar-menu {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 260px;
  overflow-y: auto;
}
.fbar-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  font-family: inherit;
  font-size: 13px;
  color: var(--text-1);
  text-align: left;
  cursor: pointer;
}
.fbar-menu-item:hover {
  background: var(--hover, rgb(64 158 255 / 8%));
}
.fbar-menu-empty {
  padding: 10px;
  font-size: 12px;
  color: var(--muted);
}
.fbar-pop-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 4px 4px;
}
.fbar-value-input {
  width: 100%;
  height: 32px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
  font-family: inherit;
  font-size: 13px;
  color: var(--text-1);
  outline: 0;
}
.fbar-value-input:focus {
  border-color: var(--accent, #409eff);
}
.fbar-pop-hint {
  font-size: 11px;
  color: var(--muted);
}
.fbar-choices {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.fbar-choices--list {
  flex-direction: column;
  gap: 1px;
  max-height: 190px;
  overflow-y: auto;
}
.fbar-choice {
  padding: 5px 11px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--bg);
  font-family: inherit;
  font-size: 12px;
  color: var(--text-1);
  cursor: pointer;
}
.fbar-choice:hover {
  border-color: var(--accent, #409eff);
}
.fbar-choice.on {
  border-color: var(--accent, #409eff);
  background: var(--accent, #409eff);
  color: #fff;
}
.fbar-choice--wide {
  width: 100%;
  border-radius: 7px;
  text-align: left;
}
.fbar-confirm {
  width: 100%;
}

.fbar-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.fchip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 4px 4px 10px;
  border: 1px solid color-mix(in srgb, var(--accent, #409eff) 40%, var(--line));
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent, #409eff) 10%, var(--surface));
  font-family: inherit;
  font-size: 12px;
  color: var(--text-1);
  cursor: pointer;
}
.fchip:hover {
  border-color: var(--accent, #409eff);
}
.fchip-label {
  color: var(--muted);
  font-size: 11px;
}
.fchip-value {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.fchip-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  color: var(--ink-2);
}
.fchip-x:hover {
  background: color-mix(in srgb, var(--accent, #409eff) 26%, transparent);
  color: var(--text-1);
}

@media (max-width: 767px) {
  .fbar-main {
    gap: 6px;
  }
  .fbar-search {
    flex: 1 1 100%;
    order: 0;
  }
  .fbar-add-wrap {
    order: 1;
  }
  .fbar-add-text {
    display: none;
  }
  .fbar-go {
    order: 2;
  }
  .fbar-reset {
    order: 3;
  }
  .fbar-pop {
    left: auto;
    right: 0;
    width: min(300px, calc(100vw - 48px));
  }
  .fchip-value {
    max-width: 130px;
  }
}
</style>
