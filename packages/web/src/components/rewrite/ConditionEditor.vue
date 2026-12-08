<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { t } from '../../i18n';
import {
  CMP_VALUES,
  DOTTED_ROOTS,
  PLAIN_ROOTS,
  conditionToJson,
  isDottedRoot,
  newGroup,
  newLeaf,
  parseConditionText,
  quickTemplate,
  type CondGroupState,
  type CondLeafState,
  type QuickTemplate,
} from './condition-model';

/**
 * 规则触发条件编辑器。
 *
 * - 对外只暴露 `modelValue`（condition JSON 文本），内部自己维护可视化状态；
 * - 已有条件无法可视化（not 节点 / 三层以上嵌套 / 未知比较符）时自动切到 JSON 模式，
 *   宁可让用户看到原始文本，也不偷偷丢掉配置；
 * - 行间关系支持 AND/OR，根组可再挂最多 2 个嵌套组（最多 2 层）。
 */
const props = defineProps<{ modelValue: string }>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();

const FIELD_LABEL: Record<string, string> = {
  status: 'condition.fieldStatus',
  method: 'condition.fieldMethod',
  path: 'condition.fieldPath',
  body: 'condition.fieldBody',
  reqBody: 'condition.fieldReqBody',
  clientIp: 'condition.fieldClientIp',
  query: 'condition.fieldQuery',
  header: 'condition.fieldHeader',
  reqHeader: 'condition.fieldReqHeader',
  user: 'condition.fieldUser',
  var: 'condition.fieldVar',
};

const CMP_LABEL: Record<string, string> = {
  eq: 'cmpEq',
  ne: 'cmpNe',
  gt: 'cmpGt',
  gte: 'cmpGte',
  lt: 'cmpLt',
  lte: 'cmpLte',
  contains: 'cmpContains',
  startsWith: 'cmpStartsWith',
  endsWith: 'cmpEndsWith',
  in: 'cmpIn',
  nin: 'cmpNin',
  exists: 'cmpExists',
  regex: 'cmpRegex',
  notRegex: 'cmpNotRegex',
  lenGt: 'cmpLenGt',
  lenLt: 'cmpLenLt',
};

const state = ref<CondGroupState>(newGroup());
const jsonMode = ref(false);
const jsonText = ref('');
const notice = ref('');

const fieldOptions = computed(() =>
  [...PLAIN_ROOTS, ...DOTTED_ROOTS].map((value) => ({ value, label: t(FIELD_LABEL[value] ?? value) })),
);

const cmpOptions = computed(() =>
  CMP_VALUES.map((value) => ({ value, label: t(`condition.${CMP_LABEL[value] ?? 'cmpEq'}`) })),
);

/** 把当前可视化状态同步给父组件（JSON 模式下不覆盖用户手写文本） */
function emitCurrent(): void {
  if (jsonMode.value) return;
  const next = conditionToJson(state.value);
  if (next !== (props.modelValue ?? '')) emit('update:modelValue', next);
}

watch(
  state,
  () => {
    if (jsonMode.value) return;
    notice.value = '';
    emitCurrent();
  },
  { deep: true },
);

watch(
  () => props.modelValue,
  (raw) => {
    const text = raw ?? '';
    // 空条件（新建规则 / 手动清空）一律回到可视化空组，避免停留在上一次的 JSON 兜底态
    if (!text) {
      jsonMode.value = false;
      jsonText.value = '';
      notice.value = '';
      if (state.value.leaves.length > 0 || state.value.groups.length > 0) state.value = newGroup();
      return;
    }
    if (jsonMode.value) {
      if (text !== jsonText.value) jsonText.value = text;
      return;
    }
    if (text === conditionToJson(state.value)) return;
    const parsed = parseConditionText(text);
    if (!parsed) {
      // 无法可视化编辑：保留原文，切 JSON 模式
      jsonMode.value = true;
      jsonText.value = text;
      notice.value = t('condition.jsonFallback');
      return;
    }
    state.value = parsed;
    notice.value = '';
  },
  { immediate: true },
);

function toggleJsonMode(): void {
  if (!jsonMode.value) {
    jsonText.value = conditionToJson(state.value);
    jsonMode.value = true;
    return;
  }
  const parsed = parseConditionText(jsonText.value);
  if (!parsed) {
    notice.value = t('condition.jsonInvalid');
    return;
  }
  state.value = parsed;
  jsonMode.value = false;
  notice.value = '';
  emitCurrent();
}

function onJsonInput(value: string): void {
  jsonText.value = value;
  emit('update:modelValue', value);
}

function applyTemplate(kind: QuickTemplate): void {
  state.value = quickTemplate(kind);
  jsonMode.value = false;
  notice.value = '';
  emitCurrent();
}

function addRow(group: CondGroupState): void {
  group.leaves.push(newLeaf());
}

function removeRow(group: CondGroupState, id: number): void {
  group.leaves = group.leaves.filter((leaf) => leaf.id !== id);
}

function addNestedGroup(): void {
  if (state.value.groups.length >= 2) return;
  state.value.groups.push(newGroup());
}

function removeNestedGroup(id: number): void {
  state.value.groups = state.value.groups.filter((group) => group.id !== id);
}

/** 切到点号根字段时清空残留子键，切到普通根字段时同样清空 */
function onRootChange(leaf: CondLeafState): void {
  if (!isDottedRoot(leaf.root)) leaf.sub = '';
}

function valuePlaceholder(leaf: CondLeafState): string {
  if (leaf.cmp === 'in' || leaf.cmp === 'nin') return t('condition.listHint');
  if (leaf.cmp === 'exists') return t('condition.boolHint');
  if (leaf.root === 'status') return '200';
  return t('condition.value');
}

function valueHint(leaf: CondLeafState): string {
  if (leaf.cmp === 'in' || leaf.cmp === 'nin') return t('condition.listHint');
  if (leaf.cmp === 'exists') return t('condition.boolHint');
  return '';
}
</script>

<template>
  <div class="cond">
    <div class="cond-head">
      <div class="cond-title">{{ t('condition.title') }}</div>
      <div class="cond-head-actions">
        <button class="btn btn--sm" type="button" @click="applyTemplate('error')">
          {{ t('condition.template4xx') }}
        </button>
        <button class="btn btn--sm" type="button" @click="applyTemplate('post')">
          {{ t('condition.templatePost') }}
        </button>
        <button class="btn btn--sm" type="button" @click="applyTemplate('bot')">
          {{ t('condition.templateBot') }}
        </button>
        <button class="btn btn--sm" type="button" @click="toggleJsonMode">
          {{ jsonMode ? t('condition.uiMode') : t('condition.jsonMode') }}
        </button>
      </div>
    </div>

    <p class="hint">{{ t('condition.hint') }}</p>
    <p v-if="notice" class="hint hint--warn">{{ notice }}</p>

    <!-- JSON 兜底：结构超出可视化范围时用 -->
    <div v-if="jsonMode" class="json-box">
      <el-input
        :model-value="jsonText"
        type="textarea"
        :rows="8"
        class="mono"
        placeholder='{"op":"pred","field":"status","cmp":"gte","value":400}'
        @update:model-value="onJsonInput"
      />
    </div>

    <template v-else>
      <div class="logic-row">
        <span class="logic-label">{{ t('condition.logic') }}</span>
        <el-select v-model="state.logic" class="logic-select" size="small">
          <el-option :label="t('condition.logicAnd')" value="and" />
          <el-option :label="t('condition.logicOr')" value="or" />
        </el-select>
      </div>

      <p v-if="state.leaves.length === 0 && state.groups.length === 0" class="cond-empty">
        {{ t('condition.empty') }}
      </p>

      <!-- 根组条件行 -->
      <div v-for="leaf in state.leaves" :key="leaf.id" class="cond-row">
        <el-select v-model="leaf.root" class="f-field" size="small" @change="onRootChange(leaf)">
          <el-option v-for="opt in fieldOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <el-input
          v-if="isDottedRoot(leaf.root)"
          v-model="leaf.sub"
          class="f-sub"
          size="small"
          :placeholder="t('condition.subKeyPlaceholder')"
        />
        <el-select v-model="leaf.cmp" class="f-cmp" size="small">
          <el-option v-for="opt in cmpOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <el-input v-model="leaf.value" class="f-value" size="small" :placeholder="valuePlaceholder(leaf)" />
        <button class="icon-btn" type="button" :title="t('condition.removeRow')" @click="removeRow(state, leaf.id)">
          ✕
        </button>
        <div v-if="valueHint(leaf)" class="row-hint">{{ valueHint(leaf) }}</div>
      </div>

      <!-- 嵌套组（最多 2 个，内部仅一层条件行） -->
      <div v-for="group in state.groups" :key="group.id" class="cond-group">
        <div class="group-head">
          <el-select v-model="group.logic" class="logic-select" size="small">
            <el-option :label="t('condition.logicAnd')" value="and" />
            <el-option :label="t('condition.logicOr')" value="or" />
          </el-select>
          <button class="icon-btn" type="button" :title="t('condition.removeGroup')" @click="removeNestedGroup(group.id)">
            ✕
          </button>
        </div>
        <div v-for="leaf in group.leaves" :key="leaf.id" class="cond-row">
          <el-select v-model="leaf.root" class="f-field" size="small" @change="onRootChange(leaf)">
            <el-option v-for="opt in fieldOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
          <el-input
            v-if="isDottedRoot(leaf.root)"
            v-model="leaf.sub"
            class="f-sub"
            size="small"
            :placeholder="t('condition.subKeyPlaceholder')"
          />
          <el-select v-model="leaf.cmp" class="f-cmp" size="small">
            <el-option v-for="opt in cmpOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
          <el-input v-model="leaf.value" class="f-value" size="small" :placeholder="valuePlaceholder(leaf)" />
          <button class="icon-btn" type="button" :title="t('condition.removeRow')" @click="removeRow(group, leaf.id)">
            ✕
          </button>
          <div v-if="valueHint(leaf)" class="row-hint">{{ valueHint(leaf) }}</div>
        </div>
        <button class="btn btn--sm" type="button" @click="addRow(group)">+ {{ t('condition.addRow') }}</button>
      </div>

      <div class="cond-actions">
        <button class="btn btn--sm" type="button" @click="addRow(state)">+ {{ t('condition.addRow') }}</button>
        <button
          class="btn btn--sm"
          type="button"
          :disabled="state.groups.length >= 2"
          :title="t('condition.depthLimit')"
          @click="addNestedGroup"
        >
          + {{ t('condition.addGroup') }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.cond {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cond-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.cond-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--ink);
}
.cond-head-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.hint--warn {
  color: var(--warn);
}
.logic-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.logic-label {
  font-size: 12px;
  color: var(--ink-2);
}
.logic-select {
  width: 170px;
}
.cond-empty {
  margin: 0;
  padding: 10px 12px;
  border: 1px dashed var(--line);
  border-radius: 10px;
  font-size: 12px;
  color: var(--muted);
}
.cond-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px;
  background: var(--field);
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}
.f-field {
  width: 132px;
}
.f-sub {
  width: 128px;
}
.f-cmp {
  width: 118px;
}
.f-value {
  flex: 1;
  min-width: 120px;
}
.row-hint {
  flex: 1 0 100%;
  font-size: 11px;
  color: var(--muted);
}
.icon-btn {
  appearance: none;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  width: 26px;
  height: 26px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  flex: none;
}
.icon-btn:hover {
  color: var(--bad, #e0483f);
  border-color: currentColor;
}
.cond-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.cond-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.json-box :deep(textarea) {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}
@media (max-width: 899px) {
  .f-field,
  .f-sub,
  .f-cmp {
    width: calc(50% - 4px);
  }
  .f-value {
    flex: 1 0 100%;
  }
}
</style>
