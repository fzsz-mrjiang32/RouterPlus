<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { json } from '@codemirror/lang-json'
import { xml } from '@codemirror/lang-xml'
import { html } from '@codemirror/lang-html'

/**
 * CodeMirror 6 包装：JSON / XML / HTML 三种语法。
 * 选 CodeMirror 而不是 Monaco：官方支持触屏与移动端软键盘。
 * 颜色全部走令牌，深色模式跟随页面。
 */
export type CodeLanguage = 'json' | 'xml' | 'html'

const props = withDefaults(
  defineProps<{ modelValue: string; language?: CodeLanguage; invalid?: boolean; readonly?: boolean }>(),
  { language: 'json', invalid: false, readonly: false },
)
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const host = ref<HTMLElement | null>(null)
const language = new Compartment()
let view: EditorView | null = null

function langExt(lang: CodeLanguage) {
  if (lang === 'xml') return xml()
  if (lang === 'html') return html()
  return json()
}

const theme = EditorView.theme({
  '&': {
    border: '1px solid var(--line-soft)',
    borderRadius: 'var(--r-ctl)',
    backgroundColor: 'var(--field)',
    color: 'var(--ink)',
    fontSize: 'var(--fs-sm)',
    minHeight: '150px',
    maxHeight: '320px',
  },
  '&.cm-focused': { outline: '2px solid var(--focus-ring)', outlineOffset: '2px' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-content': { padding: 'var(--sp-2) 0', caretColor: 'var(--brand)' },
  '.cm-gutters': {
    backgroundColor: 'var(--field)',
    color: 'var(--muted)',
    border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'var(--hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--hover)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--brand-line)',
  },
  '.cm-cursor': { borderLeftColor: 'var(--brand)' },
})

onMounted(() => {
  if (!host.value) return
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        language.of(langExt(props.language)),
        theme,
        EditorView.lineWrapping,
        EditorState.readOnly.of(props.readonly),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit('update:modelValue', update.state.doc.toString())
        }),
      ],
    }),
  })
})

watch(
  () => props.modelValue,
  (value) => {
    if (!view) return
    if (value !== view.state.doc.toString()) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
    }
  },
)

watch(
  () => props.language,
  (lang) => {
    view?.dispatch({ effects: language.reconfigure(langExt(lang)) })
  },
)

watch(
  () => props.invalid,
  (bad) => {
    if (!host.value) return
    host.value.classList.toggle('is-invalid', bad)
  },
)

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})
</script>

<template>
  <div ref="host" class="editor" :class="{ 'is-invalid': invalid }" />
</template>

<style scoped>
.editor {
  width: 100%;
  overflow: hidden;
  border-radius: var(--r-ctl);
}
.editor.is-invalid {
  box-shadow: 0 0 0 1px var(--bad);
}
</style>