<script setup lang="ts">
/**
 * CF 风格国家选择器：搜索（中文 / 英文名 / ISO 码）+ 勾选列表 + 已选 chips + 全选/清空。
 *
 * 设计动机（WAF 国家策略保存失效的次生病根）：
 * 原实现是 NSelect + tag 多选框，用户手敲的国家名一旦与 ip-api 返回的
 * IpGeo.country 差一个字，后端 geoKey 全等匹配就静默失效；且 blur 不会把未回车的
 * 文本写进 v-model，表现为「填了国家却提示没填」。这里改成受控候选 + 显式自定义输入，
 * 既保留兜底能力，又让值始终可见、可校验。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessageBox } from '../ui/feedback';
import LucideIcon from './LucideIcon.vue';
import { COUNTRY_OPTIONS, countryCode, countryLabel } from '../utils/geo-options';
import { t } from '../i18n';

const props = withDefaults(
  defineProps<{
    modelValue: string | string[];
    multiple?: boolean;
    placeholder?: string;
  }>(),
  { multiple: false, placeholder: '' },
);

const emit = defineEmits<{
  (event: 'update:modelValue', value: string | string[]): void;
}>();

const root = ref<HTMLElement | null>(null);
const open = ref(false);
const query = ref('');
const custom = ref('');

const selected = computed<string[]>(() => {
  const value = props.modelValue;
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim() !== '');
  return typeof value === 'string' && value.trim() !== '' ? [value] : [];
});

/**
 * 候选渲染上限。
 *
 * 全量 249 个国家一次性铺进面板，每次打开都要创建两百多个按钮节点——
 * 在低端设备上「点开选择器」会有肉眼可见的卡顿，而用户几乎不会滚到第 80 条之后。
 * 这里限制首屏渲染数量（搜索命中多时同样截断），并用「已选置顶 + 输入即筛」保证可达性：
 * 想找冷门国家就敲两个字母，比滚动快得多。
 */
const RENDER_LIMIT = 60;

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  const matched = !q
    ? COUNTRY_OPTIONS
    : COUNTRY_OPTIONS.filter((option) => {
        const code = (option.code ?? '').toLowerCase();
        return (
          option.label.includes(q) ||
          option.value.toLowerCase().includes(q) ||
          code === q ||
          code.includes(q)
        );
      });
  // 已选国家置顶：多选后再打开面板，已选项应该一眼可见，而不是被截断到看不见
  const chosen = matched.filter((option) => selected.value.includes(option.value));
  const others = matched.filter((option) => !selected.value.includes(option.value));
  return [...chosen, ...others].slice(0, RENDER_LIMIT);
});

/** 命中总数（截断前），用于在列表底部提示「还有多少条，请输入缩小范围」 */
const matchCount = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return COUNTRY_OPTIONS.length;
  return COUNTRY_OPTIONS.filter((option) => {
    const code = (option.code ?? '').toLowerCase();
    return (
      option.label.includes(q) ||
      option.value.toLowerCase().includes(q) ||
      code === q ||
      code.includes(q)
    );
  }).length;
});

/** chips 折叠：选了很多国家时只展示前几个，其余显示 +N，避免控件被撑成一面墙 */
const CHIP_LIMIT = 3;
const visibleChips = computed(() => selected.value.slice(0, CHIP_LIMIT));
const hiddenChipCount = computed(() => Math.max(0, selected.value.length - CHIP_LIMIT));

function isSelected(value: string): boolean {
  return selected.value.includes(value);
}

function choose(value: string): void {
  if (!props.multiple) {
    emit('update:modelValue', isSelected(value) ? '' : value);
    open.value = false;
    return;
  }
  const next = isSelected(value)
    ? selected.value.filter((item) => item !== value)
    : [...selected.value, value];
  emit('update:modelValue', next);
}

function remove(value: string): void {
  if (!props.multiple) {
    emit('update:modelValue', '');
    return;
  }
  emit('update:modelValue', selected.value.filter((item) => item !== value));
}

/**
 * 全选。
 *
 * 全量 249 个国家在 WAF 里等于「每个国家落一条规则」，误点一下就是 249 条，
 * 清理起来非常痛苦。超过阈值时先确认，明确告诉用户会生成多少条规则。
 * 选择器本身不落库，所以这里的文案只描述「将选中多少项」，由调用方决定后果。
 */
const SELECT_ALL_CONFIRM_THRESHOLD = 20;

async function selectAll(): Promise<void> {
  const all = COUNTRY_OPTIONS.map((option) => option.value);
  if (all.length > SELECT_ALL_CONFIRM_THRESHOLD) {
    try {
      await ElMessageBox.confirm(
        t('wafAccess.countrySelectAllConfirm', { n: all.length }),
        t('wafAccess.countrySelectAll'),
        { type: 'warning', confirmButtonText: t('common.confirm'), cancelButtonText: t('common.cancel') },
      );
    } catch {
      return;
    }
  }
  emit('update:modelValue', all);
}

function clearAll(): void {
  emit('update:modelValue', props.multiple ? [] : '');
}

/** 自定义国家显式入库： trimming 后写入，杜绝空格/错字静默失效 */
function addCustom(): void {
  const value = custom.value.trim();
  if (!value) return;
  if (!props.multiple) {
    emit('update:modelValue', value);
    open.value = false;
  } else if (!selected.value.includes(value)) {
    emit('update:modelValue', [...selected.value, value]);
  }
  custom.value = '';
  query.value = '';
}

function onDocumentClick(event: MouseEvent): void {
  if (root.value && !root.value.contains(event.target as Node)) open.value = false;
}

function onEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape') open.value = false;
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onEscape);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onEscape);
});
</script>

<template>
  <div ref="root" class="country-picker">
    <div
      class="cp-control"
      :class="{ 'is-open': open }"
      role="button"
      tabindex="0"
      :aria-expanded="open"
      @click="open = !open"
      @keydown.enter.prevent="open = !open"
      @keydown.space.prevent="open = !open"
    >
      <template v-if="selected.length">
        <span v-for="value in visibleChips" :key="value" class="cp-chip">
          <span class="cp-code-badge mono">{{ countryCode(value) || '--' }}</span>
          <span class="cp-chip-label">{{ countryLabel(value) }}</span>
          <button
            type="button"
            class="cp-chip-x"
            :title="t('wafAccess.countryRemove')"
            @click.stop="remove(value)"
          >
            <LucideIcon name="x" :size="10" />
          </button>
        </span>
        <span v-if="hiddenChipCount > 0" class="cp-chip cp-chip--more mono">+{{ hiddenChipCount }}</span>
      </template>
      <span v-else class="cp-placeholder">{{ placeholder || t('wafAccess.countriesPh') }}</span>
      <LucideIcon name="chevron-down" :size="14" class="cp-caret" />
    </div>

    <div v-if="open" class="cp-panel" @click.stop>
      <div class="cp-search">
        <LucideIcon name="search" :size="13" />
        <input v-model="query" type="text" :placeholder="t('wafAccess.countrySearchPh')" />
      </div>
      <div class="cp-tools">
        <button type="button" @click="selectAll">{{ t('wafAccess.countrySelectAll') }}</button>
        <span class="cp-tools-sep"></span>
        <button type="button" @click="clearAll">{{ t('wafAccess.countryClear') }}</button>
        <span class="cp-count mono">{{ selected.length }}/{{ COUNTRY_OPTIONS.length }}</span>
      </div>
      <div class="cp-list">
        <button
          v-for="option in filtered"
          :key="option.value"
          type="button"
          class="cp-option"
          :class="{ on: isSelected(option.value) }"
          @click="choose(option.value)"
        >
          <span class="cp-check"><LucideIcon v-if="isSelected(option.value)" name="check" :size="11" /></span>
          <span class="cp-code-badge mono">{{ option.code ?? '--' }}</span>
          <span class="cp-name">{{ option.label }}</span>
        </button>
        <div v-if="filtered.length === 0" class="cp-empty muted">{{ t('common.none') }}</div>
        <!-- 截断提示：避免「搜出来很多但只看到 60 条」被误解为数据缺失 -->
        <div v-else-if="matchCount > filtered.length" class="cp-more muted">
          {{ t('wafAccess.countryMore', { shown: filtered.length, total: matchCount }) }}
        </div>
      </div>
      <div class="cp-custom">
        <input
          v-model="custom"
          type="text"
          :placeholder="t('wafAccess.countryCustomPh')"
          @keydown.enter.prevent="addCustom"
        />
        <button type="button" class="btn btn--sm" @click="addCustom">{{ t('wafAccess.countryAdd') }}</button>
      </div>
      <div class="cp-custom-hint">{{ t('wafAccess.countryCustomHint') }}</div>
    </div>
  </div>
</template>

<style scoped>
.country-picker {
  position: relative;
  width: 100%;
}
.cp-control {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--sp-1);
  min-height: var(--ctl-h);
  padding: var(--sp-1) var(--sp-6) var(--sp-1) var(--sp-2);
  box-sizing: border-box;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field, var(--surface));
  color: var(--ink);
  font-size: var(--text-sm);
  cursor: pointer;
  position: relative;
  transition: border-color 0.15s;
}
.cp-control:hover,
.cp-control.is-open {
  border-color: var(--accent);
}
.cp-caret {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted);
  pointer-events: none;
}
.cp-placeholder {
  color: var(--muted);
}
.cp-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-1);
  height: 22px;
  padding: 0 var(--sp-1) 0 var(--sp-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.cp-chip--more {
  padding: 0 var(--sp-2);
  color: var(--muted);
  font-size: var(--text-xs);
  font-weight: 650;
}
.cp-more {
  padding: var(--sp-2);
  text-align: center;
  font-size: var(--text-xs);
}
.cp-chip-x {
  display: grid;
  place-items: center;
  width: 15px;
  height: 15px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.cp-chip-x:hover {
  background: var(--line-soft);
  color: var(--bad);
}
.cp-panel {
  position: absolute;
  top: calc(100% + 5px);
  left: 0;
  right: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  box-shadow: 0 14px 34px -14px rgba(16, 24, 40, 0.38);
}
.cp-search {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border-bottom: 1px solid var(--line-soft);
  color: var(--muted);
}
.cp-search input,
.cp-custom input {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 var(--sp-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--field, var(--surface));
  color: var(--ink);
  font-family: inherit;
  font-size: var(--text-sm);
  outline: none;
}
.cp-search input:focus,
.cp-custom input:focus {
  border-color: var(--accent);
}
.cp-tools {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border-bottom: 1px solid var(--line-soft);
  font-size: var(--text-xs);
}
.cp-tools > button {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-family: inherit;
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
}
.cp-tools > button:hover {
  text-decoration: underline;
}
.cp-tools-sep {
  width: 1px;
  height: 11px;
  background: var(--line);
}
.cp-count {
  margin-left: auto;
  color: var(--muted);
  font-size: var(--text-2xs);
}
.cp-list {
  max-height: 226px;
  overflow-y: auto;
  padding: var(--sp-1);
}
.cp-option {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  height: 30px;
  padding: 0 var(--sp-2);
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-2);
  font-family: inherit;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
}
.cp-option:hover {
  background: var(--field);
}
.cp-option.on {
  color: var(--ink);
  font-weight: 600;
}
.cp-check {
  display: grid;
  place-items: center;
  width: 13px;
  height: 13px;
  flex: none;
  border: 1px solid var(--line);
  border-radius: 3px;
  color: var(--accent);
}
.cp-option.on .cp-check {
  border-color: var(--accent);
}
/* ISO 码徽标替代旗帜 emoji：无 emoji 字体的 Linux 上 emoji 会显示成豆腐块 */
.cp-code-badge {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 16px;
  flex: none;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: var(--field, var(--surface));
  color: var(--muted);
  font-size: var(--text-2xs);
  line-height: 1;
}
.cp-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-empty {
  padding: var(--sp-4) var(--sp-2);
  text-align: center;
  font-size: var(--text-sm);
}
.cp-custom {
  display: flex;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3) var(--sp-1);
  border-top: 1px solid var(--line-soft);
}
.cp-custom-hint {
  padding: 0 var(--sp-3) var(--sp-2);
  color: var(--muted);
  font-size: var(--text-2xs);
  line-height: 1.4;
}
</style>
