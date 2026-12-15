<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type * as Monaco from 'monaco-editor';
import { useIsMobile } from '../composables/useMedia';
import { highlightCode } from '../utils/highlight';

/**
 * 只读代码查看器。
 * 桌面走 Monaco；手机走 <pre>（可横向滑动、可长按选择复制），
 * 既不加载 1MB+ 的编辑器，也不会出现触屏光标错位。
 * 手机端同样做轻量语法高亮（v0.7.0），与编辑器平替共用 utils/highlight。
 */
const props = withDefaults(
  defineProps<{
    value: string;
    language?: string;
    minHeight?: number;
    maxHeight?: number;
  }>(),
  { language: 'plaintext', minHeight: 120, maxHeight: 520 },
);

const isMobile = useIsMobile();
const host = ref<HTMLDivElement | null>(null);

/** 手机端 <pre> 的高亮内容（转义在 utils/highlight 内完成，可安全 v-html） */
const highlighted = computed(() => highlightCode(props.value ?? '', props.language));

let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
let offTheme: (() => void) | null = null;

const height = computed(() => {
  const lines = Math.max(1, (props.value || '').split('\n').length);
  return Math.min(props.maxHeight, Math.max(props.minHeight, lines * 19 + 24));
});

const mobileHeight = computed(() => {
  const lines = Math.max(1, (props.value || '').split('\n').length);
  return Math.min(Math.max(props.minHeight, lines * 18 + 20), Math.min(props.maxHeight, 360));
});

async function init(): Promise<void> {
  if (editor || isMobile.value || !host.value) return;
  const [{ default: monaco, BASE_OPTIONS, applyMonacoTheme }, { useThemeStore }] = await Promise.all([
    import('../monaco-setup'),
    import('../stores/theme'),
  ]);
  const store = useThemeStore();
  applyMonacoTheme(store.mode === 'dark');
  editor = monaco.editor.create(host.value, {
    ...BASE_OPTIONS,
    value: props.value ?? '',
    language: props.language,
    theme: store.mode === 'dark' ? 'rpplus-dark' : 'rpplus-light',
    readOnly: true,
    domReadOnly: true,
    renderValidationDecorations: 'off',
  });
  offTheme = store.$subscribe(() => void applyMonacoTheme(store.mode === 'dark'));
}

onMounted(() => void init());

watch(
  () => props.value,
  (next) => {
    if (!editor) return;
    const text = next ?? '';
    if (editor.getValue() !== text) editor.setValue(text);
  },
);

watch(
  () => props.language,
  async (lang) => {
    if (!editor) return;
    const monaco = (await import('../monaco-setup')).default;
    const model = editor.getModel();
    if (model && lang) monaco.editor.setModelLanguage(model, lang);
  },
);

onBeforeUnmount(() => {
  offTheme?.();
  editor?.dispose();
  editor = null;
});
</script>

<template>
  <pre
    v-if="isMobile"
    class="code-pre mono"
    :style="{ maxHeight: `${mobileHeight}px` }"
  ><code class="code-pre-code" v-html="highlighted"></code></pre>
  <div v-else ref="host" class="code-viewer" :style="{ height: `${height}px` }"></div>
</template>

<style scoped>
.code-viewer {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  overflow: hidden;
  background: var(--field);
}
.code-pre {
  margin: 0;
  padding: var(--sp-3) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  color: var(--ink);
  font-size: var(--text-sm);
  line-height: 1.5;
  overflow: auto;
  white-space: pre;
  -webkit-overflow-scrolling: touch;
}
.code-pre-code {
  font: inherit;
}
.code-pre :deep(.hl-key),
.code-pre :deep(.hl-tag) {
  color: #2f5cf6;
}
.code-pre :deep(.hl-str) {
  color: #0f9d6b;
}
.code-pre :deep(.hl-num) {
  color: #b45309;
}
.code-pre :deep(.hl-lit) {
  color: #7c3aed;
}
:global(html.dark) .code-pre :deep(.hl-key),
:global(html.dark) .code-pre :deep(.hl-tag) {
  color: #8fa6ff;
}
:global(html.dark) .code-pre :deep(.hl-str) {
  color: #4ecb9a;
}
:global(html.dark) .code-pre :deep(.hl-num) {
  color: #e0a45c;
}
:global(html.dark) .code-pre :deep(.hl-lit) {
  color: #c39bff;
}
</style>
