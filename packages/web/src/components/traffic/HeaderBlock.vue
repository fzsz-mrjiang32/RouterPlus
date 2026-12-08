<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import CodeEditor from '../CodeEditor.vue';
import CopyIcon from '../CopyIcon.vue';
import LucideIcon from '../LucideIcon.vue';
import { t } from '../../i18n';
import { isPrivateHeader, REDACTED } from '../../utils/copy-formats';
import type { HeaderPair } from '../../types';

/**
 * HTTP 头展示块：raw / JSON 双模式、复制全部 / 按字段复制。
 * Q10 固定六个隐私头默认圆点掩码，眼睛是逐字段、会话内的临时解锁。
 * F10.2：复制入口统一为 CopyIcon 图标按钮（保留掩码语义：未解锁复制 <redacted> 占位）。
 */
const props = withDefaults(
  defineProps<{
    pairs: HeaderPair[];
    title: string;
    modelValue: string;
    /** 切换记录时由父级改变，用来重置临时解锁态 */
    resetKey: string;
    editable?: boolean;
  }>(),
  { editable: true },
);

const emit = defineEmits<{
  'update:modelValue': [string];
  'update:unlocked': [string[]];
}>();

const mode = ref<'raw' | 'json'>('raw');
const unlocked = ref<Set<string>>(new Set<string>());

function keyOf(key: string): string {
  return key.trim().toLowerCase();
}

function isPrivate(key: string): boolean {
  return isPrivateHeader(key);
}

function isUnlocked(key: string): boolean {
  return unlocked.value.has(keyOf(key));
}

function displayValue(header: HeaderPair): string {
  return isPrivate(header.key) && !isUnlocked(header.key) ? '••••' : header.value;
}

/** JSON 模式下用 JSON.stringify 转义值，避免值里的引号破坏展示结构。 */
function jsonValue(header: HeaderPair): string {
  return JSON.stringify(displayValue(header));
}

function jsonKey(key: string): string {
  return JSON.stringify(key);
}

function toggleUnlocked(header: HeaderPair): void {
  if (!isPrivate(header.key)) return;
  const next = new Set(unlocked.value);
  const key = keyOf(header.key);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  unlocked.value = next;
  emit('update:unlocked', [...next]);
}

/** 未解锁的隐私头复制 <redacted> 占位（与复制为 cURL 同语义，Q4/Q10） */
function copyValue(header: HeaderPair): string {
  return isPrivate(header.key) && !isUnlocked(header.key) ? REDACTED : header.value;
}

/** 复制全部：跟随当前 raw/JSON 模式 */
const allCopyText = computed<string>(() => {
  const lines = props.pairs.map((h) => {
    const value = copyValue(h);
    return mode.value === 'json' ? `  ${JSON.stringify(h.key)}: ${JSON.stringify(value)}` : `${h.key}: ${value}`;
  });
  return mode.value === 'json' ? `{\n${lines.join(',\n')}\n}` : lines.join('\n');
});

watch(
  () => props.resetKey,
  () => {
    unlocked.value = new Set<string>();
    mode.value = 'raw';
    emit('update:unlocked', []);
  },
);
</script>

<template>
  <div class="header-block">
    <div class="hb-head">
      <span class="label">{{ title }} ({{ pairs.length }})</span>
      <span class="grow"></span>
      <span class="hb-mode">
        <button type="button" :class="{ on: mode === 'raw' }" @click="mode = 'raw'">{{ t('header.raw') }}</button>
        <button type="button" :class="{ on: mode === 'json' }" @click="mode = 'json'">{{ t('header.json') }}</button>
      </span>
      <CopyIcon :value="allCopyText" :label="t('header.copyAll')" />
    </div>

    <div class="hb-note mono">{{ t('header.privateHint') }}</div>

    <div v-if="mode === 'json'" class="hb-json">{</div>
    <div class="hdr-table">
      <div v-for="(h, i) in pairs" :key="`${h.key}-${i}`" class="hdr-row">
        <span class="hdr-k mono">
          <template v-if="mode === 'json'">{{ jsonKey(h.key) }}:</template>
          <template v-else>{{ h.key }}</template>
        </span>
        <span class="hdr-v mono">
          <template v-if="mode === 'json'">{{ jsonValue(h) }}</template>
          <template v-else>{{ displayValue(h) }}</template><template v-if="mode === 'json' && i < pairs.length - 1">,</template>
        </span>
        <button
          v-if="isPrivate(h.key)"
          class="hdr-icon"
          type="button"
          :title="isUnlocked(h.key) ? t('header.hide') : t('header.reveal')"
          @click="toggleUnlocked(h)"
        >
          <LucideIcon :name="isUnlocked(h.key) ? 'eye-off' : 'eye'" :size="13" />
        </button>
        <CopyIcon :value="copyValue(h)" :label="t('header.copyField')" />
      </div>
      <div v-if="pairs.length === 0" class="empty">{{ t('common.empty') }}</div>
    </div>
    <div v-if="mode === 'json'" class="hb-json">}</div>

    <div v-if="editable" class="hb-editor">
      <div class="hb-editor-label">{{ t('detail.editDraft') }}</div>
      <CodeEditor
        :model-value="modelValue"
        language="json"
        :min-height="90"
        :max-height="260"
        @update:model-value="emit('update:modelValue', $event)"
      />
      <div class="hb-hint mono">{{ t('detail.editHint') }}</div>
    </div>
  </div>
</template>

<style scoped>
.header-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.hb-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.hb-mode {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 999px;
  overflow: hidden;
}
.hb-mode button {
  appearance: none;
  border: 0;
  background: var(--surface);
  color: var(--muted);
  font-family: inherit;
  font-size: 10.5px;
  padding: 3px 9px;
  cursor: pointer;
}
.hb-mode button.on {
  background: var(--accent-16);
  color: var(--accent);
  font-weight: 700;
}
.hb-note {
  font-size: 10px;
  color: var(--muted);
}
.hdr-table {
  border: 1px solid var(--line-soft);
  border-radius: 10px;
  overflow: hidden;
}
.hdr-row {
  display: grid;
  grid-template-columns: minmax(96px, 32%) minmax(0, 1fr) 26px 30px;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line-soft);
}
.hdr-row:last-child {
  border-bottom: 0;
}
.hdr-k {
  font-size: 11px;
  color: var(--muted);
  word-break: break-all;
}
.hdr-v {
  font-size: 11px;
  color: var(--ink-2);
  word-break: break-all;
}
.hdr-icon {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  padding: 3px;
  display: inline-grid;
  place-items: center;
}
.hdr-icon:hover {
  color: var(--accent);
  background: var(--hover-bg);
  border-radius: 6px;
}
.hb-json {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
}
.hb-editor {
  margin-top: 4px;
}
.hb-editor-label {
  font-size: 11px;
  color: var(--ink-2);
  margin-bottom: 4px;
}
.hb-hint {
  margin-top: 4px;
  font-size: 10px;
  color: var(--muted);
}
</style>
