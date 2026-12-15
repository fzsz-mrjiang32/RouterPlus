<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type * as Monaco from 'monaco-editor';
import { useIsMobile } from '../composables/useMedia';
import { highlightCode } from '../utils/highlight';
import { t } from '../i18n';

/**
 * 可编辑代码编辑器。
 *
 * - 桌面：Monaco（按需动态加载，不进入首屏 chunk），自带高亮与 JSON 校验
 * - 手机：降级为等宽 textarea，但保留两样关键能力（v0.7.0）：
 *   1. 语法高亮 —— 透明 textarea 叠在高亮 pre 上，滚动实时同步
 *   2. JSON 语法检查 —— 实时解析并提示出错行号；HTML 等任意文本照常可填
 *   Monaco 在触屏上光标定位、软键盘、横向滚动都很糟，与其硬塞不如给一个
 *   能正常打字、又看得清结构的输入框。
 */
const props = withDefaults(
  defineProps<{
    modelValue: string;
    language?: string;
    minHeight?: number;
    maxHeight?: number;
    placeholder?: string;
  }>(),
  { language: 'json', minHeight: 140, maxHeight: 420, placeholder: '' },
);

const emit = defineEmits<{ 'update:modelValue': [string] }>();

const isMobile = useIsMobile();
const host = ref<HTMLDivElement | null>(null);
const ready = ref(false);
const hlLayer = ref<HTMLPreElement | null>(null);

let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
let syncing = false;
let offTheme: (() => void) | null = null;

const height = computed(() => {
  const lines = Math.max(1, (props.modelValue || '').split('\n').length);
  return Math.min(props.maxHeight, Math.max(props.minHeight, lines * 19 + 24));
});

/** 手机端 textarea 高度：按行数自适应，但最多 45vh，避免把弹窗撑爆 */
const mobileHeight = computed(() => {
  const lines = Math.max(1, (props.modelValue || '').split('\n').length);
  return Math.min(Math.max(props.minHeight, lines * 20 + 20), Math.min(props.maxHeight, 360));
});

/* ---------------- 手机端：高亮层 + JSON 语法检查 ---------------- */

const highlighted = computed(() => highlightCode(props.modelValue ?? '', props.language));

const lang = computed(() => (props.language || '').toLowerCase());

/** language=json 时实时校验；为空视为合法（不催促还没开始填的用户） */
const lintMessage = computed(() => {
  if (lang.value !== 'json') return '';
  const text = props.modelValue ?? '';
  if (!text.trim()) return '';
  try {
    JSON.parse(text);
    return '';
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const m = /position (\d+)/.exec(msg);
    if (m) {
      const pos = Number(m[1]);
      const upto = text.slice(0, Math.min(pos, text.length));
      const line = upto.split('\n').length;
      const col = pos - upto.lastIndexOf('\n');
      return t('editor.jsonErrorLine', { line, col });
    }
    // 新版 V8 的报错常不带 position，兜底展示原始信息（截断防爆屏）
    return t('editor.jsonInvalid', { msg: msg.length > 80 ? `${msg.slice(0, 80)}…` : msg });
  }
});

/** textarea 滚动时让高亮层跟着走（两者内容、字号、行高完全一致） */
function syncScroll(e: Event): void {
  const ta = e.target as HTMLTextAreaElement;
  const pre = hlLayer.value;
  if (pre) {
    pre.scrollTop = ta.scrollTop;
    pre.scrollLeft = ta.scrollLeft;
  }
}

async function initMonaco(): Promise<void> {
  if (editor || isMobile.value || !host.value) return;
  const [{ default: monaco, BASE_OPTIONS, applyMonacoTheme }, { useThemeStore }] = await Promise.all([
    import('../monaco-setup'),
    import('../stores/theme'),
  ]);
  const store = useThemeStore();
  applyMonacoTheme(store.mode === 'dark');
  editor = monaco.editor.create(host.value, {
    ...BASE_OPTIONS,
    value: props.modelValue ?? '',
    language: props.language,
    theme: store.mode === 'dark' ? 'rpplus-dark' : 'rpplus-light',
    placeholder: props.placeholder,
  });
  editor.onDidChangeModelContent(() => {
    if (!editor || syncing) return;
    emit('update:modelValue', editor.getValue());
  });
  offTheme = store.$subscribe(() => {
      void applyMonacoTheme(store.mode === 'dark');
  });
  ready.value = true;
  // RP++：弹窗复用时 modelValue 可能在 Monaco 异步加载期间变化，watch 在 editor
  // 尚未创建时提前 return；这里在创建完成后再对齐一次，杜绝「上传/导入文件后编辑器不更新」。
  const latest = props.modelValue ?? '';
  if (editor.getValue() !== latest) {
    syncing = true;
    editor.setValue(latest);
    syncing = false;
  }
}

onMounted(() => void initMonaco());

watch(
  () => props.modelValue,
  (next) => {
    if (!editor) return;
    const text = next ?? '';
    if (editor.getValue() === text) return;
    syncing = true;
    editor.setValue(text);
    syncing = false;
  },
  { flush: 'post' },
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

function onInput(e: Event): void {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value);
  updateBreadcrumb(e.target as HTMLTextAreaElement);
}

/* ---------- v0.10.0 C1：手机端嵌套层级面包屑（仿 VSCode sticky scroll） ---------- */
const breadcrumb = ref<string>('');

/** 根据光标所在行，用括号栈推断其祖先 key 路径。仅处理 JSON 结构，失败时返回空串。 */
function pathAt(text: string, lineIndex: number): string {
  const lines = text.split('\n');
  const stack: Array<{ key: string | null; isArray: boolean }> = [];
  for (let i = 0; i <= lineIndex && i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lineIndex) {
      // 当前行若是 "key": { 则未闭合，把 key 也视为一层
      const m = /^\s*"([^"]+)"\s*:\s*([[{])/.exec(line);
      const segs = stack.map((s) => s.key ?? (s.isArray ? '[]' : '{}')).filter(Boolean);
      if (m) segs.push(m[1]);
      return segs.join(' › ');
    }
    const keyMatch = /^\s*"([^"]+)"\s*:/.exec(line);
    const closes = (line.match(/[}\]]/g) ?? []).length;
    const opens = (line.match(/[{[]/g) ?? []).length;
    // 先压栈（本行开启的对象/数组，key 作为该层标签）
    for (let o = 0; o < opens - closes; o += 1) {
      stack.push({ key: keyMatch ? keyMatch[1] : null, isArray: /\[/.test(line) });
    }
    // 再弹栈（本行闭合的括号，可能多于开启）
    for (let c = 0; c < closes - opens; c += 1) stack.pop();
  }
  return '';
}

function updateBreadcrumb(ta: HTMLTextAreaElement): void {
  if (props.language && props.language.toLowerCase() !== 'json') {
    breadcrumb.value = '';
    return;
  }
  const upto = ta.value.slice(0, ta.selectionStart);
  const lineIndex = upto.split('\n').length - 1;
  breadcrumb.value = pathAt(ta.value, lineIndex);
}

/** 光标移动/点击时更新面包屑（手机端点按定位光标） */
function onCursor(e: Event): void {
  updateBreadcrumb(e.target as HTMLTextAreaElement);
}
</script>

<template>
  <div v-if="isMobile" class="code-mobile" :class="{ 'is-invalid': !!lintMessage }">
    <div v-if="breadcrumb" class="code-breadcrumb mono" :title="breadcrumb">{{ breadcrumb }}</div>
    <div class="code-mobile-box" :style="{ height: `${mobileHeight}px` }">
      <pre ref="hlLayer" class="code-hl mono" aria-hidden="true"><code v-html="highlighted"></code></pre>
      <textarea
        class="code-input mono"
        :value="modelValue"
        :placeholder="placeholder"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
        wrap="off"
        @input="onInput"
        @scroll="syncScroll"
        @click="onCursor"
        @keyup="onCursor"
        @select="onCursor"
      ></textarea>
    </div>
    <div v-if="lintMessage" class="code-lint mono">{{ lintMessage }}</div>
  </div>
  <div v-else ref="host" class="code-editor" :style="{ height: `${height}px` }">
    <span v-if="!ready" class="mono loading">{{ placeholder || '…' }}</span>
  </div>
</template>

<style scoped>
.code-editor {
  position: relative;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  overflow: hidden;
  background: var(--field);
}
.loading {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--muted);
  font-size: var(--text-sm);
}

/* ---------- 手机端：高亮层 + 透明 textarea ---------- */
/* v0.10.0 C1：固定在编辑器顶部的嵌套层级面包屑 */
.code-breadcrumb {
  position: sticky;
  top: 0;
  z-index: 3;
  font-size: var(--text-xs);
  line-height: 1.4;
  padding: var(--sp-1) var(--sp-3);
  color: var(--accent, #2f5cf6);
  background: var(--field);
  border: 1px solid var(--line);
  border-bottom: 0;
  border-radius: var(--ctl-radius) var(--ctl-radius) 0 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.code-breadcrumb + .code-mobile-box {
  border-radius: 0 0 var(--ctl-radius) var(--ctl-radius);
}
.code-mobile-box {
  position: relative;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  overflow: hidden;
}
.code-mobile.is-invalid .code-mobile-box {
  border-color: var(--bad, #dc2626);
}
/* 高亮层与输入层必须共用同一套字体度量，否则会错位 */
.code-hl,
.code-input {
  position: absolute;
  inset: 0;
  margin: 0;
  border: 0;
  width: 100%;
  height: 100%;
  padding: var(--sp-3) var(--sp-3);
  font-size: var(--text-lg);
  line-height: 1.55;
  white-space: pre;
  overflow: auto;
  tab-size: 2;
}
.code-hl {
  pointer-events: none;
  color: var(--ink);
  overflow: hidden;
}
.code-hl code {
  font: inherit;
}
.code-input {
  resize: none;
  outline: none;
  background: transparent;
  /* 文字本体透明（由高亮层渲染），只保留光标与选区 */
  color: transparent;
  caret-color: var(--ink);
  -webkit-text-size-adjust: 100%;
}
.code-input::placeholder {
  color: var(--muted);
}
.code-input::selection {
  background: rgba(47, 92, 246, 0.22);
}
.code-lint {
  margin-top: 5px;
  font-size: var(--text-xs);
  color: var(--bad, #dc2626);
  word-break: break-all;
}

/* 高亮 token 配色：与 Monaco 主题色板一致（字符串绿 / 数字橙 / 键蓝） */
.code-hl :deep(.hl-key) {
  color: #2f5cf6;
}
.code-hl :deep(.hl-str) {
  color: #0f9d6b;
}
.code-hl :deep(.hl-num) {
  color: #b45309;
}
.code-hl :deep(.hl-lit) {
  color: #7c3aed;
}
.code-hl :deep(.hl-tag) {
  color: #2f5cf6;
}
/* 暗色模式（html.dark）：与 Monaco dark 主题色板一致 */
:global(html.dark) .code-hl :deep(.hl-key),
:global(html.dark) .code-hl :deep(.hl-tag) {
  color: #8fa6ff;
}
:global(html.dark) .code-hl :deep(.hl-str) {
  color: #4ecb9a;
}
:global(html.dark) .code-hl :deep(.hl-num) {
  color: #e0a45c;
}
:global(html.dark) .code-hl :deep(.hl-lit) {
  color: #c39bff;
}
</style>
