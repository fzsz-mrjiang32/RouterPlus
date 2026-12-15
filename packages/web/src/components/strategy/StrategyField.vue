<script setup lang="ts">
import { computed } from 'vue';
import { NButton, NInput, NInputNumber, NSelect, NSwitch } from 'naive-ui';
import type { StrategyFieldDef } from '../../types';
import { t } from '../../i18n';

/**
 * 递归字段渲染（策略编辑器表单页）。
 *
 * 直接改写父级对象（`target[key] = ...`），不走 v-model 链——
 * 策略有 6 层嵌套 + 数组套数组，逐层 emit 会写出几百行样板。
 * 父组件把 target 包在 reactive 里，改完自动触发重新渲染。
 */
const props = defineProps<{
  def: StrategyFieldDef;
  target: Record<string, unknown>;
  /** 深度，用于缩进与卡片层级 */
  depth?: number;
}>();

const depth = computed(() => props.depth ?? 0);
const value = computed({
  get: () => props.target[props.def.key],
  set: (v: unknown) => {
    props.target[props.def.key] = v;
  },
});

const isLeaf = computed(() => !['object', 'object[]'].includes(props.def.type));

/** 字符串数组 ↔ 逗号串（后端已兼容两种写法，这里用逗号串更好填） */
const arrayText = computed({
  get: () => (Array.isArray(value.value) ? (value.value as string[]).join(', ') : ''),
  set: (v: string) => {
    value.value = v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  },
});

function addItem(): void {
  const cur = Array.isArray(value.value) ? (value.value as unknown[]) : [];
  cur.push({});
  value.value = cur;
}

function removeItem(idx: number): void {
  const cur = Array.isArray(value.value) ? (value.value as unknown[]) : [];
  cur.splice(idx, 1);
  value.value = cur;
}

function itemLabel(item: unknown, idx: number): string {
  if (item && typeof item === 'object') {
    const rec = item as Record<string, unknown>;
    const name = rec.packageName ?? rec.name ?? rec.appName ?? rec.softwareTimeName ?? rec.desktopThemeSoftwarePackageName;
    if (typeof name === 'string' && name.trim()) return `${name} #${idx + 1}`;
  }
  return `#${idx + 1}`;
}

const items = computed(() => (Array.isArray(value.value) ? (value.value as Record<string, unknown>[]) : []));
</script>

<template>
  <div class="sf" :class="[`sf--${def.type}`, `sf-depth-${Math.min(depth, 3)}`]">
    <!-- 对象：字段组 -->
    <template v-if="def.type === 'object'">
      <div class="sf-group">
        <div class="sf-group-head">
          <span class="sf-group-title">{{ def.label }}</span>
          <span v-if="def.hint" class="sf-hint">{{ def.hint }}</span>
        </div>
        <div class="sf-group-body">
          <StrategyField
            v-for="child in def.fields"
            :key="child.key"
            :def="child"
            :target="(value as Record<string, unknown>)"
            :depth="depth + 1"
          />
        </div>
      </div>
    </template>

    <!-- 对象数组：可增删列表 -->
    <template v-else-if="def.type === 'object[]'">
      <div class="sf-array">
        <div class="sf-array-head">
          <span class="sf-label">{{ def.label }}</span>
          <span class="sf-count">{{ items.length }}</span>
          <span v-if="def.hint" class="sf-hint">{{ def.hint }}</span>
          <NButton size="small" quaternary type="primary" @click="addItem">{{ t('strategy.addItem') }}</NButton>
        </div>
        <div v-if="items.length === 0" class="sf-empty">{{ t('strategy.emptyList') }}</div>
        <div v-for="(item, idx) in items" :key="idx" class="sf-item">
          <div class="sf-item-head">
            <span class="sf-item-title">{{ itemLabel(item, idx) }}</span>
            <NButton size="small" quaternary type="error" @click="removeItem(idx)">{{ t('common.delete') }}</NButton>
          </div>
          <StrategyField
            v-for="child in def.fields"
            :key="child.key"
            :def="child"
            :target="item"
            :depth="depth + 1"
          />
        </div>
      </div>
    </template>

    <!-- 叶子 -->
    <div v-else class="sf-leaf">
      <label class="sf-label" :title="def.hint || ''">{{ def.label }}</label>
      <div class="sf-control">
        <NSelect
          v-if="def.options"
          v-model:value="value as string"
          :options="def.options.map((o) => ({ label: o, value: o }))"
          size="small"
          class="sf-input"
        />
        <NSwitch v-else-if="def.type === 'bool'" v-model:value="value as boolean" />
        <NInputNumber
          v-else-if="def.type === 'int' || def.type === 'long'"
          v-model:value="value as number"
          size="small"
          class="sf-input sf-input--num"
        />
        <NInput v-else-if="def.type === 'string[]'" v-model:value="arrayText" size="small" class="sf-input" :placeholder="t('strategy.commaHint')" />
        <NInput v-else v-model:value="value as string" size="small" class="sf-input" />
      </div>
      <span v-if="def.hint" class="sf-hint sf-hint--inline">{{ def.hint }}</span>
    </div>
  </div>
</template>

<style scoped>
.sf {
  min-width: 0;
}
.sf-leaf {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr);
  gap: var(--sp-2) var(--sp-3);
  align-items: center;
  padding: var(--sp-1) 0;
}
.sf-label {
  font-size: var(--text-sm);
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sf-control {
  min-width: 0;
}
.sf-input {
  width: 100%;
}
.sf-input--num {
  max-width: 200px;
}
.sf-hint {
  font-size: var(--text-xs);
  color: var(--text-3);
  line-height: 1.5;
}
.sf-hint--inline {
  grid-column: 2;
  margin-top: -4px;
}
.sf-group {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-3) var(--sp-3);
  margin: 8px 0;
  background: var(--field);
}
.sf-group-head {
  display: flex;
  align-items: baseline;
  gap: var(--sp-3);
  margin-bottom: 6px;
}
.sf-group-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-1);
}
.sf-group-body {
  display: flex;
  flex-direction: column;
}
.sf-array {
  margin: 8px 0;
}
.sf-array-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.sf-count {
  font-size: var(--text-xs);
  color: var(--text-3);
  background: var(--hover-bg);
  border-radius: 999px;
  padding: 0 var(--sp-2);
}
.sf-empty {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-2) 0;
}
.sf-item {
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3) var(--sp-3);
  margin-bottom: 8px;
}
.sf-item-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
}
.sf-item-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-2);
}
</style>
