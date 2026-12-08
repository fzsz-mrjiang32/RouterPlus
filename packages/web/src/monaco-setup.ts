import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';

interface MonacoEnvironmentLike {
  getWorker: (workerId: string, label: string) => Worker;
}

/** Vite worker 注入：JSON 用专用 worker，其余走编辑器基础 worker */
(self as unknown as { MonacoEnvironment: MonacoEnvironmentLike }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    if (label === 'json') return new jsonWorker();
    return new editorWorker();
  },
};

/** 自定义浅色主题，与设计令牌一致（背景 --field，注释灰、字符串绿、数字橙） */
monaco.editor.defineTheme('cloudctl-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '8b95a7', fontStyle: 'italic' },
    { token: 'string', foreground: '0f9d6b' },
    { token: 'number', foreground: 'b45309' },
    { token: 'keyword', foreground: '2f5cf6' },
    { token: 'type', foreground: '7c3aed' },
    { token: 'delimiter', foreground: '7b8698' },
    { token: 'tag', foreground: '2f5cf6' },
    { token: 'attribute.name', foreground: 'b45309' },
  ],
  colors: {
    'editor.background': '#fbfbfd',
    'editor.foreground': '#0f172a',
    'editorLineNumber.foreground': '#b6bec9',
    'editorLineNumber.activeForeground': '#7b8698',
    'editorGutter.background': '#fbfbfd',
    'editor.lineHighlightBackground': '#f3f5fa',
    'editor.selectionBackground': '#dbe2ff',
    'editorIndentGuide.background1': '#eef0f4',
    'editorIndentGuide.activeBackground1': '#dfe3ec',
    'editorWidget.border': '#e6e8ee',
    'editorSuggestWidget.background': '#ffffff',
    'scrollbarSlider.background': '#dfe3ec80',
    'scrollbarSlider.hoverBackground': '#cfd5e0aa',
  },
});


/** 暗色主题：与 dark.css 的 --surface / --ink 对齐 */
monaco.editor.defineTheme('cloudctl-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '6e7c90', fontStyle: 'italic' },
    { token: 'string', foreground: '4ecb9a' },
    { token: 'number', foreground: 'e0a45c' },
    { token: 'keyword', foreground: '8fa6ff' },
    { token: 'type', foreground: 'c39bff' },
    { token: 'delimiter', foreground: '8b98ab' },
    { token: 'tag', foreground: '8fa6ff' },
    { token: 'attribute.name', foreground: 'e0a45c' },
  ],
  colors: {
    'editor.background': '#0f1520',
    'editor.foreground': '#e8ecf3',
    'editorLineNumber.foreground': '#4a5568',
    'editorLineNumber.activeForeground': '#8b98ab',
    'editorGutter.background': '#0f1520',
    'editor.lineHighlightBackground': '#161e2b',
    'editor.selectionBackground': '#2b3a5e',
    'editorIndentGuide.background1': '#1c2533',
    'editorIndentGuide.activeBackground1': '#2b374b',
    'editorWidget.border': '#242b38',
    'editorSuggestWidget.background': '#141b26',
    'scrollbarSlider.background': '#2b374b80',
    'scrollbarSlider.hoverBackground': '#3a4a64aa',
  },
});

/** 全局切换编辑器主题（影响所有已创建的实例） */
export function applyMonacoTheme(dark: boolean): void {
  monaco.editor.setTheme(dark ? 'cloudctl-dark' : 'cloudctl-light');
}

/** 所有编辑器共用的基础配置 */
export const BASE_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: 'cloudctl-light',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  fontSize: 12.5,
  lineHeight: 19,
  minimap: { enabled: false },
  lineNumbers: 'on',
  scrollBeyondLastLine: false,
  automaticLayout: true,
  renderLineHighlight: 'line',
  padding: { top: 10, bottom: 10 },
  folding: true,
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
  wordWrap: 'on',
  contextmenu: false,
  overviewRulerLanes: 0,
  guides: { indentation: true },
};

export default monaco;
