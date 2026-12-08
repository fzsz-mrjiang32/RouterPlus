<script setup lang="ts">
/**
 * preferenceCustom 编辑器（v0.9.8）。
 *
 * preferenceCustom 是整包设备管控配置的 JSON 文本，客户端 Gson 按字段名逐字解析，
 * 写错一个键不报错也不生效。所以提供：
 *   1. 208 字段分组表单（按真实类型渲染，未配置字段保持 undefined，不强转 false）；
 *   2. 原始 JSON 视图（与表单双向同步，失焦 600ms 回写）；
 *   3. 未知键 / 类型不符的行内提示（保存前就能看到）。
 * 嵌套对象 / Map / List 只给 JSON 子视图，避免用假表单误导。
 */
import { computed, reactive, ref, watch } from 'vue';
import type { StrategyCatalog } from '../../types';
import { t } from '../../i18n';

const props = defineProps<{
  catalog: StrategyCatalog['preference'] | null;
  modelValue: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const rawTab = ref<'form' | 'json'>('form');
const rawText = ref(typeof props.modelValue === 'string' ? props.modelValue : '');
const editingRaw = ref(false);
const focusedComplex = ref<string | null>(null);
const complexDrafts = reactive<Record<string, string>>({});
let rawTimer: ReturnType<typeof setTimeout> | null = null;

const parsed = computed(() => {
  const text = rawText.value;
  if (!text.trim()) return { value: null as Record<string, unknown> | null, error: '' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { value: null, error: `JSON 语法错误：${(e as Error).message}` };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { value: null, error: 'preferenceCustom 顶层必须是对象' };
  }
  return { value: value as Record<string, unknown>, error: '' };
});

const knownKeys = computed(() => new Set(props.catalog?.groups.flatMap((g) => g.fields.map((f) => f.key)) ?? []));

const unknownKeys = computed(() => {
  const obj = parsed.value.value;
  return obj ? Object.keys(obj).filter((k) => !knownKeys.value.has(k)) : [];
});

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

const typeMismatches = computed(() => {
  const obj = parsed.value.value;
  if (!obj) return [];
  const defs = new Map(props.catalog?.groups.flatMap((g) => g.fields.map((f) => [f.key, f.type] as const)) ?? []);
  const out: Array<{ key: string; expected: string; actual: string }> = [];
  for (const [key, value] of Object.entries(obj)) {
    const expected = defs.get(key);
    if (!expected) continue;
    const actual = typeOf(value);
    const ok =
      expected === 'bool'
        ? actual === 'boolean'
        : expected === 'bool?'
          ? actual === 'boolean' || actual === 'null'
          : expected === 'str'
            ? actual === 'string'
            : expected === 'num'
              ? actual === 'number'
              : expected === 'list'
                ? actual === 'array'
                : expected === 'map' || expected === 'object'
                  ? actual === 'object'
                  : true;
    if (!ok) out.push({ key, expected, actual });
  }
  return out;
});

const issueCount = computed(() => (parsed.value.error ? 1 : 0) + unknownKeys.value.length + typeMismatches.value.length);

/** 父组件（表单/JSON 页）改动 → 同步原始视图；正在输入时不抢光标 */
watch(
  () => props.modelValue,
  (v) => {
    if (editingRaw.value) return;
    rawText.value = typeof v === 'string' ? v : '';
  },
);

/** 表单编辑 → 序列化回字符串（保留未知键，顺序稳定） */
function writeValue(key: string, value: unknown): void {
  const obj: Record<string, unknown> = { ...(parsed.value.value ?? {}) };
  if (value === undefined) delete obj[key];
  else obj[key] = value;
  const ordered: Record<string, unknown> = {};
  for (const f of props.catalog?.groups.flatMap((g) => g.fields) ?? []) {
    if (Object.prototype.hasOwnProperty.call(obj, f.key)) ordered[f.key] = obj[f.key];
  }
  for (const k of Object.keys(obj)) {
    if (!Object.prototype.hasOwnProperty.call(ordered, k)) ordered[k] = obj[k];
  }
  emit('update:modelValue', JSON.stringify(ordered, null, 2));
}

function boolValue(key: string): string {
  const v = parsed.value.value?.[key];
  if (v === undefined) return 'unset';
  if (v === null) return 'null';
  return v ? 'true' : 'false';
}

function onBool(key: string, v: string): void {
  if (v === 'unset') writeValue(key, undefined);
  else if (v === 'null') writeValue(key, null);
  else writeValue(key, v === 'true');
}

function onScalar(key: string, value: string, numeric: boolean): void {
  if (!value.trim()) {
    writeValue(key, undefined);
    return;
  }
  writeValue(key, numeric ? Number(value) : value);
}

function isComplex(type: string): boolean {
  return type === 'list' || type === 'map' || type === 'object';
}

watch(
  () => parsed.value.value,
  (obj) => {
    if (!obj) return;
    for (const f of props.catalog?.groups.flatMap((g) => g.fields) ?? []) {
      if (!isComplex(f.type) || focusedComplex.value === f.key) continue;
      complexDrafts[f.key] = obj[f.key] === undefined ? '' : JSON.stringify(obj[f.key], null, 2);
    }
  },
);

function onComplexInput(key: string, text: string): void {
  complexDrafts[key] = text;
  focusedComplex.value = key;
}

function onComplexBlur(key: string, type: string): void {
  if (focusedComplex.value === key) focusedComplex.value = null;
  const text = complexDrafts[key] ?? '';
  if (!text.trim()) {
    writeValue(key, undefined);
    return;
  }
  try {
    const value = JSON.parse(text);
    const valid =
      type === 'list' ? Array.isArray(value) : type === 'map' || type === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value) : true;
    if (valid) writeValue(key, value);
  } catch {
    /* 语法错时保留草稿，不写回，问题面板会提示原始 JSON 解析失败 */
  }
}

function onRawInput(text: string): void {
  editingRaw.value = true;
  rawText.value = text;
  if (rawTimer) clearTimeout(rawTimer);
  rawTimer = setTimeout(() => {
    editingRaw.value = false;
    emit('update:modelValue', rawText.value);
  }, 600);
}

function switchTab(next: 'form' | 'json'): void {
  if (next === 'json' && rawTimer) {
    clearTimeout(rawTimer);
    rawTimer = null;
    editingRaw.value = false;
    emit('update:modelValue', rawText.value);
  }
  rawTab.value = next;
}
</script>

<template>
  <div class="pref-panel">
    <div class="pref-top">
      <p class="pref-tip">
        {{ t('strategy.preferenceTip', { n: catalog?.count ?? 208 }) }}
      </p>
      <div class="pref-tabs">
        <el-radio-group :model-value="rawTab" size="small" @update:model-value="(v: unknown) => switchTab(String(v) as 'form' | 'json')">
          <el-radio-button value="form">{{ t('strategy.tabForm') }}</el-radio-button>
          <el-radio-button value="json">{{ t('strategy.tabJson') }}</el-radio-button>
        </el-radio-group>
        <span v-if="issueCount" class="pref-issues">{{ t('strategy.issues', { n: issueCount }) }}</span>
      </div>
    </div>

    <template v-if="rawTab === 'json'">
      <el-input
        :model-value="rawText"
        type="textarea"
        :rows="22"
        class="pref-raw"
        spellcheck="false"
        @update:model-value="(v: unknown) => onRawInput(String(v))"
      />
    </template>

    <template v-else>
      <div v-if="parsed.error" class="pref-error">{{ parsed.error }}</div>
      <div v-if="unknownKeys.length" class="pref-error">
        {{ t('strategy.preferenceUnknown') }}: {{ unknownKeys.join(', ') }}
      </div>
      <div v-for="m in typeMismatches" :key="m.key" class="pref-error">
        {{ t('strategy.preferenceType', { key: m.key, expected: m.expected, actual: m.actual }) }}
      </div>

      <el-collapse v-if="catalog" class="pref-groups">
        <el-collapse-item v-for="g in catalog.groups" :key="g.key" :name="g.key">
          <template #title>
            <span class="pref-group-title">{{ g.label }}</span>
            <span class="pref-group-count">{{ g.fields.length }}</span>
          </template>
          <div class="pref-fields">
            <div v-for="f in g.fields" :key="f.key" class="pref-field">
              <label class="pref-label" :title="f.key">{{ f.label }}</label>
              <div class="pref-control">
                <!-- 三态布尔：未配置 / true / false（bool? 额外保留 null） -->
                <el-select
                  v-if="f.type === 'bool' || f.type === 'bool?'"
                  :model-value="boolValue(f.key)"
                  size="small"
                  class="pref-input"
                  @update:model-value="(v: unknown) => onBool(f.key, String(v))"
                >
                  <el-option value="unset" :label="t('strategy.unset')" />
                  <el-option value="true" label="true" />
                  <el-option value="false" label="false" />
                  <el-option v-if="f.type === 'bool?'" value="null" label="null" />
                </el-select>

                <el-input
                  v-else-if="f.type === 'str' || f.type === 'num'"
                  :model-value="parsed.value?.[f.key] === undefined ? '' : String(parsed.value[f.key])"
                  size="small"
                  class="pref-input"
                  :placeholder="t('strategy.unset')"
                  @update:model-value="(v: unknown) => onScalar(f.key, String(v), f.type === 'num')"
                />

                <el-input
                  v-else
                  :model-value="complexDrafts[f.key] ?? ''"
                  type="textarea"
                  :rows="3"
                  class="pref-input"
                  spellcheck="false"
                  :placeholder="f.type === 'list' ? '[]' : '{}'"
                  @update:model-value="(v: unknown) => onComplexInput(f.key, String(v))"
                  @blur="onComplexBlur(f.key, f.type)"
                />
              </div>
              <span class="pref-key">{{ f.key }}</span>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
      <div v-else class="pref-loading">{{ t('common.loading') }}</div>
    </template>
  </div>
</template>

<style scoped>
.pref-panel {
  padding: 4px 0 10px;
}
.pref-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.pref-tip {
  font-size: 12px;
  color: var(--text-2);
  margin: 2px 0;
  line-height: 1.6;
}
.pref-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.pref-issues {
  font-size: 11px;
  color: #b42318;
}
.pref-raw :deep(textarea) {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
}
.pref-error {
  font-size: 11.5px;
  color: #b42318;
  background: #fdf2f1;
  border: 1px solid #f4c7c3;
  border-radius: 8px;
  padding: 6px 10px;
  margin-bottom: 6px;
}
.pref-groups {
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}
.pref-group-title {
  font-size: 12.5px;
  font-weight: 600;
}
.pref-group-count {
  margin-left: 8px;
  font-size: 11px;
  color: var(--text-3);
}
.pref-fields {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 2px 6px 8px;
}
.pref-field {
  display: grid;
  grid-template-columns: minmax(120px, 190px) minmax(140px, 1fr) minmax(90px, 170px);
  align-items: center;
  gap: 8px;
}
.pref-label {
  font-size: 12px;
  color: var(--text-1);
}
.pref-key {
  font-size: 10px;
  color: var(--text-3);
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pref-input {
  width: 100%;
}
.pref-input :deep(textarea) {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
}
.pref-loading {
  font-size: 12px;
  color: var(--text-3);
  padding: 20px;
}
@media (max-width: 900px) {
  .pref-field {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
