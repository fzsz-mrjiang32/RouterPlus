<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
import { t } from '../i18n';
import JsonTreeView from './rewrite/JsonTreeView.vue';
import {
  addChildBySegments,
  defaultForKind,
  deleteBySegments,
  getBySegments,
  kindOf,
  parseAsKind,
  pathToSegments,
  renameKeyBySegments,
  setBySegments,
  valueToText,
  type JsonKind,
  type PathSeg,
} from '../utils/json-path';

/**
 * JSON 字段编辑器（双栏，可复用）。
 *
 * - 左栏：JSON 树，任意节点可选中（含对象/数组容器），箭头单独展开/折叠；
 * - 右栏：对选中节点做「改值 / 换类型 / 重命名 / 增删字段」的图形化操作；
 * - 底部：源码编辑器，与树双向同步，手改源码后树即时刷新，保留展开状态。
 *
 * 只接收 JSON 文本作为 modelValue；非法 JSON 时展示错误并停用树操作，
 * 但源码编辑器始终可写，便于用户直接修正。
 */
const CodeEditor = defineAsyncComponent(() => import('./CodeEditor.vue'));

const props = withDefaults(
  defineProps<{
    modelValue: string;
    minHeight?: number;
    maxHeight?: number;
    compact?: boolean;
    /** 非 JSON 内容（如 mock HTML）不报错，仅停用树编辑，源码照常可写 */
    softParse?: boolean;
  }>(),
  { minHeight: 120, maxHeight: 300, compact: false, softParse: false },
);
const emit = defineEmits<{ 'update:modelValue': [string] }>();

const parsed = ref<unknown>(null);
const parseError = ref('');
/** softParse 下内容不是 JSON：不报错，仅标记为不可用 */
const notJson = ref(false);

const KIND_OPTIONS: Array<{ value: JsonKind; labelKey: string }> = [
  { value: 'string', labelKey: 'jsonEditor.typeString' },
  { value: 'number', labelKey: 'jsonEditor.typeNumber' },
  { value: 'boolean', labelKey: 'jsonEditor.typeBoolean' },
  { value: 'null', labelKey: 'jsonEditor.typeNull' },
  { value: 'object', labelKey: 'jsonEditor.typeObject' },
  { value: 'array', labelKey: 'jsonEditor.typeArray' },
];
const kindLabel = (k: JsonKind): string => t(KIND_OPTIONS.find((o) => o.value === k)?.labelKey ?? 'jsonEditor.typeString');
/** NSelect 用 options 数组（label 跟随语言） */
const kindOptions = computed(() => KIND_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })));

function parseText(raw: string): void {
  const text = String(raw ?? '');
  if (!text.trim()) {
    parsed.value = null;
    parseError.value = '';
    return;
  }
  try {
    parsed.value = JSON.parse(text) as unknown;
    parseError.value = '';
    notJson.value = false;
  } catch (e) {
    if (props.softParse) {
      // mock 体允许 HTML / 纯文本：不报错，停用图形面板，源码仍可写
      notJson.value = true;
      parseError.value = '';
      parsed.value = null;
      return;
    }
    // 保留上一份合法结构，避免输入过程中树突然清空；错误提示会明确告诉用户
    parseError.value = e instanceof Error ? e.message : String(e);
  }
}

watch(
  () => props.modelValue,
  (raw) => parseText(raw),
  { immediate: true },
);

const selectedPath = ref('data');
const segments = computed<PathSeg[]>(() => pathToSegments(selectedPath.value));
const selectedValue = computed<unknown>(() => getBySegments(parsed.value, segments.value));
const selectedExists = computed(() => selectedPath.value !== 'data' && selectedValue.value === undefined);
const selectedKind = computed<JsonKind>(() => kindOf(selectedValue.value));
const canHaveChildren = computed(() => selectedKind.value === 'object' || selectedKind.value === 'array');

/** 右栏编辑态 */
const editKind = ref<JsonKind>('string');
const editText = ref('');
const keyName = ref('');
const addKey = ref('');
const addKind = ref<JsonKind>('string');
const addValue = ref('');

function isContainerRoot(): boolean {
  const k = kindOf(parsed.value);
  return k === 'object' || k === 'array';
}

function syncEditor(): void {
  const v = selectedValue.value;
  const k = kindOf(v);
  editKind.value = k;
  editText.value = valueToText(v, k);
  const segs = segments.value;
  keyName.value = segs.length ? String(segs[segs.length - 1]) : '';
  addKey.value = '';
  addValue.value = '';
  addKind.value = 'string';
}

watch(selectedPath, syncEditor, { immediate: true });

/** 每次结构变动后替换顶层引用，触发 JsonTreeView 重建；并回到新的选中路径 */
function commit(nextPath?: string): void {
  if (parsed.value !== null && typeof parsed.value === 'object') {
    parsed.value = JSON.parse(JSON.stringify(parsed.value)) as unknown;
  }
  const text = JSON.stringify(parsed.value ?? null, null, 2);
  parseError.value = '';
  emit('update:modelValue', text);
  if (nextPath) {
    selectedPath.value = nextPath;
  } else {
    syncEditor();
  }
}

function onSelect(path: string): void {
  selectedPath.value = path || 'data';
}

/** 切换类型：给出该类型的默认文本，用户再点「应用」确认 */
function onKindChange(next: JsonKind): void {
  editKind.value = next;
  editText.value = valueToText(defaultForKind(next), next);
}

function applyValue(): void {
  if (parseError.value) {
    ElMessage.warning(t('jsonEditor.parseBlock'));
    return;
  }
  if (selectedPath.value === 'data') {
    // 根节点换类型：整体替换
    const parsedValue = parseAsKind(editText.value, editKind.value);
    if (!parsedValue.ok) {
      ElMessage.warning(t('jsonEditor.valueInvalid'));
      return;
    }
    parsed.value = parsedValue.value;
    commit('data');
    ElMessage.success(t('jsonEditor.saved'));
    return;
  }
  const parsedValue = parseAsKind(editText.value, editKind.value);
  if (!parsedValue.ok) {
    ElMessage.warning(t('jsonEditor.valueInvalid'));
    return;
  }
  if (!setBySegments(parsed.value, segments.value, parsedValue.value)) {
    ElMessage.warning(t('jsonEditor.pathGone'));
    return;
  }
  commit();
  ElMessage.success(t('jsonEditor.saved'));
}

function applyRename(): void {
  if (parseError.value || selectedPath.value === 'data') return;
  const name = keyName.value.trim();
  if (!name) {
    ElMessage.warning(t('jsonEditor.keyRequired'));
    return;
  }
  const segs = segments.value;
  const parent = segs.slice(0, -1).join('.');
  const prefix = parent ? `${parent}.` : 'data.';
  if (!renameKeyBySegments(parsed.value, segs, name)) {
    ElMessage.warning(t('jsonEditor.renameFailed'));
    return;
  }
  commit(`${prefix}${name}`);
  ElMessage.success(t('jsonEditor.saved'));
}

function applyAdd(child: boolean): void {
  if (parseError.value) return;
  let targetSegs: PathSeg[];
  let key: string;
  if (child) {
    if (!canHaveChildren.value) {
      ElMessage.warning(t('jsonEditor.notContainer'));
      return;
    }
    targetSegs = segments.value;
    key = addKey.value.trim();
    if (selectedKind.value === 'object' && !key) {
      ElMessage.warning(t('jsonEditor.keyRequired'));
      return;
    }
  } else {
    // 新增同级：插到父容器；根节点无同级
    if (selectedPath.value === 'data') {
      ElMessage.warning(t('jsonEditor.noSiblingAtRoot'));
      return;
    }
    targetSegs = segments.value.slice(0, -1);
    key = addKey.value.trim();
    if (!key && targetSegs.length === 0) {
      ElMessage.warning(t('jsonEditor.keyRequired'));
      return;
    }
  }
  const parsedValue = parseAsKind(addValue.value || valueToText(defaultForKind(addKind.value), addKind.value), addKind.value);
  if (!parsedValue.ok) {
    ElMessage.warning(t('jsonEditor.valueInvalid'));
    return;
  }
  if (Array.isArray(getBySegments(parsed.value, targetSegs))) key = '';
  if (!addChildBySegments(parsed.value, targetSegs, key, parsedValue.value)) {
    ElMessage.warning(t('jsonEditor.addFailed'));
    return;
  }
  // 数组用新下标，对象用键名
  const parent = targetSegs.length ? `data.${targetSegs.join('.')}` : 'data';
  const nextPath = Array.isArray(getBySegments(parsed.value, targetSegs))
    ? `${parent}.${(getBySegments(parsed.value, targetSegs) as unknown[]).length - 1}`
    : `${parent === 'data' ? 'data' : parent}.${key}`;
  commit(nextPath);
  ElMessage.success(t('jsonEditor.saved'));
}

function applyDelete(): void {
  if (parseError.value || selectedPath.value === 'data') {
    ElMessage.warning(t('jsonEditor.cannotDeleteRoot'));
    return;
  }
  if (!deleteBySegments(parsed.value, segments.value)) {
    ElMessage.warning(t('jsonEditor.pathGone'));
    return;
  }
  const segs = segments.value;
  const parent = segs.slice(0, -1).join('.');
  commit(parent ? `data.${parent}` : 'data');
  ElMessage.success(t('jsonEditor.saved'));
}

function formatJson(): void {
  if (parseError.value || parsed.value === null) {
    ElMessage.warning(t('jsonEditor.parseBlock'));
    return;
  }
  commit();
  ElMessage.success(t('jsonEditor.formatted'));
}
</script>

<template>
  <div class="jfe" :class="{ 'jfe--compact': compact }">
    <div class="jfe-toolbar">
      <span class="jfe-title">{{ t('jsonEditor.title') }}</span>
      <span class="grow"></span>
      <span v-if="parseError" class="jfe-error" :title="parseError">{{ t('jsonEditor.parseError') }}</span>
      <button class="btn btn--sm" type="button" :disabled="!!parseError || parsed === null" @click="formatJson">
        {{ t('jsonEditor.format') }}
      </button>
    </div>

    <p class="jfe-hint">{{ t('jsonEditor.hint') }}</p>
    <p v-if="notJson" class="jfe-hint jfe-hint--warn">{{ t('jsonEditor.softParseHint') }}</p>

    <div v-if="notJson" class="jfe-empty jfe-empty--soft">{{ t('jsonEditor.notJsonBody') }}</div>
    <div v-else class="jfe-grid">
      <!-- 左：JSON 树 -->
      <section class="jfe-pane">
        <div class="jfe-pane-head">{{ t('jsonEditor.tree') }}</div>
        <div v-if="!isContainerRoot()" class="jfe-empty">{{ t('jsonEditor.notContainerRoot') }}</div>
        <JsonTreeView
          v-else
          :data="parsed"
          :selected-path="selectedPath"
          editable
          preserve-expanded
          @select="onSelect"
        />
      </section>

      <!-- 右：选中节点的图形化编辑 -->
      <section class="jfe-pane jfe-edit">
        <div class="jfe-pane-head">
          {{ t('jsonEditor.node') }}
          <code class="jfe-path mono" :title="selectedPath">{{ selectedPath }}</code>
        </div>
        <p v-if="selectedExists" class="jfe-empty jfe-empty--warn">{{ t('jsonEditor.pathGone') }}</p>
        <template v-else>
          <div class="jfe-row">
            <label class="jfe-label">{{ t('jsonEditor.type') }}</label>
            <NSelect
              :value="editKind"
              :options="kindOptions"
              size="small"
              class="jfe-kind"
              @update:value="(v: unknown) => onKindChange(v as JsonKind)"
            />
            <span class="jfe-badge mono" :class="`jfe-badge--${editKind}`">{{ kindLabel(editKind) }}</span>
          </div>

          <div class="jfe-row jfe-row--col">
            <label class="jfe-label">{{ t('jsonEditor.value') }}</label>
            <NInput
              v-if="editKind === 'object' || editKind === 'array'"
              v-model:value="editText"
              type="textarea"
              :rows="compact ? 3 : 5"
              class="mono jfe-textarea"
              :placeholder="editKind === 'array' ? '[]' : '{}'"
            />
            <NInput
              v-else-if="editKind === 'boolean'"
              :value="editText"
              size="small"
              class="mono"
              :placeholder="t('jsonEditor.boolHint')"
              @update:value="(v: string) => (editText = v)"
            />
            <NInput
              v-else
              v-model:value="editText"
              size="small"
              class="mono"
              :placeholder="t('jsonEditor.valuePlaceholder')"
            />
          </div>

          <div class="jfe-row">
            <button class="btn btn--sm btn--primary" type="button" @click="applyValue">
              {{ t('jsonEditor.applyValue') }}
            </button>
          </div>

          <div v-if="selectedPath !== 'data'" class="jfe-sub">
            <div class="jfe-sub-title">{{ t('jsonEditor.renameTitle') }}</div>
            <div class="jfe-row">
              <NInput v-model:value="keyName" size="small" class="mono" :placeholder="t('jsonEditor.keyPlaceholder')" />
              <button class="btn btn--sm" type="button" @click="applyRename">{{ t('jsonEditor.rename') }}</button>
            </div>
          </div>

          <div class="jfe-sub">
            <div class="jfe-sub-title">{{ t('jsonEditor.addTitle') }}</div>
            <div class="jfe-row">
              <NSelect v-model:value="addKind" :options="kindOptions" size="small" class="jfe-kind" />
              <NInput
                v-if="selectedPath === 'data' || selectedKind === 'object' || !canHaveChildren"
                v-model:value="addKey"
                size="small"
                class="mono jfe-add-key"
                :placeholder="t('jsonEditor.keyPlaceholder')"
              />
              <NInput v-model:value="addValue" size="small" class="mono jfe-add-val" :placeholder="t('jsonEditor.addValuePh')" />
            </div>
            <div class="jfe-row jfe-row--actions">
              <button class="btn btn--sm" type="button" :disabled="!isContainerRoot()" @click="applyAdd(true)">
                {{ t('jsonEditor.addChild') }}
              </button>
              <button class="btn btn--sm" type="button" @click="applyAdd(false)">
                {{ t('jsonEditor.addSibling') }}
              </button>
              <button class="btn btn--sm btn--danger" type="button" @click="applyDelete">
                {{ t('jsonEditor.delete') }}
              </button>
            </div>
          </div>
        </template>
      </section>
    </div>

    <div class="jfe-source">
      <div class="jfe-pane-head">{{ t('jsonEditor.source') }}</div>
      <CodeEditor
        :model-value="modelValue ?? ''"
        language="json"
        :min-height="minHeight"
        :max-height="maxHeight"
        @update:model-value="(v: string) => emit('update:modelValue', v)"
      />
    </div>
  </div>
</template>

<style scoped>
.jfe {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.jfe-toolbar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.jfe-title {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--ink);
}
.grow {
  flex: 1;
}
.jfe-error {
  font-size: var(--text-xs);
  color: var(--bad);
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jfe-hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--muted);
}
.jfe-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
  gap: var(--sp-3);
  align-items: start;
}
.jfe-pane {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-width: 0;
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.jfe-pane-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--ink-2);
}
.jfe-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent);
  font-size: var(--text-xs);
  font-weight: 400;
}
.jfe-empty {
  padding: var(--sp-4) var(--sp-3);
  font-size: var(--text-sm);
  color: var(--muted);
  text-align: center;
}
.jfe-empty--warn {
  color: var(--warn);
}
.jfe-hint--warn {
  color: var(--warn);
}
.jfe-empty--soft {
  padding: var(--sp-5) var(--sp-3);
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius);
}
.jfe-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.jfe-row--col {
  flex-direction: column;
  align-items: stretch;
  gap: var(--sp-1);
}
.jfe-row--actions {
  margin-top: 2px;
}
.jfe-label {
  font-size: var(--text-xs);
  color: var(--muted);
  flex: none;
}
.jfe-kind {
  width: 130px;
  flex: none;
}
.jfe-badge {
  font-size: var(--text-2xs);
  padding: 2px var(--sp-2);
  border-radius: 6px;
  border: 1px solid var(--line);
  color: var(--muted);
}
.jfe-badge--string { color: #0f9d6b; border-color: color-mix(in srgb, #0f9d6b 35%, transparent); }
.jfe-badge--number { color: #2f5cf6; border-color: color-mix(in srgb, #2f5cf6 35%, transparent); }
.jfe-badge--boolean { color: #b45309; border-color: color-mix(in srgb, #b45309 35%, transparent); }
.jfe-textarea :deep(textarea) {
  font-size: var(--text-sm);
  line-height: 1.5;
}
.jfe-add-key {
  flex: 1 1 120px;
  min-width: 90px;
}
.jfe-add-val {
  flex: 1 1 140px;
  min-width: 90px;
}
.jfe-sub {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  padding-top: var(--sp-2);
  border-top: 1px dashed var(--line);
}
.jfe-sub-title {
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--muted);
}
.jfe-source {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.jfe--compact .jfe-grid {
  grid-template-columns: 1fr;
}
@media (max-width: 899px) {
  .jfe-grid {
    grid-template-columns: 1fr;
  }
}
</style>
