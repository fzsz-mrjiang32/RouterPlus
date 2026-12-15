<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { t } from '../../i18n';

/**
 * JSON 树视图（无第三方依赖）。
 *
 * - 递归展开成扁平行，用缩进表达层级，避免递归组件带来的 props/emit 折腾；
 * - 只让叶子可被选中，点容器是折叠/展开；
 * - 节点数超过 500 默认折叠，超过 3000 截断并提示，避免大响应把页面卡死。
 */
type Kind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

interface TreeRow {
  /** 点路径，根为 `data`，子节点形如 `data.list.0.name` */
  path: string;
  /** 显示用键名 */
  name: string;
  depth: number;
  kind: Kind;
  value: unknown;
  childCount: number;
  hasChildren: boolean;
  /** 叶子预览文本 */
  preview: string;
}

const MAX_NODES = 3000;
const COLLAPSE_OVER = 500;
const MAX_DEPTH = 24;

const props = withDefaults(
  defineProps<{ data: unknown; selectedPath?: string; editable?: boolean; preserveExpanded?: boolean }>(),
  { selectedPath: '', editable: false, preserveExpanded: false },
);
const emit = defineEmits<{ select: [path: string, value: unknown] }>();

const rows = ref<TreeRow[]>([]);
const truncated = ref(false);
const expanded = ref<Set<string>>(new Set());

function kindOf(value: unknown): Kind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
}

function previewOf(value: unknown, kind: Kind): string {
  if (kind === 'object') return `{${Object.keys(value as Record<string, unknown>).length}}`;
  if (kind === 'array') return `[${(value as unknown[]).length}]`;
  if (kind === 'null') return 'null';
  if (kind === 'string') {
    const text = value as string;
    return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  }
  return String(value);
}

function entriesOf(value: unknown, kind: Kind): Array<[string, unknown]> {
  if (kind === 'object') return Object.entries(value as Record<string, unknown>);
  if (kind === 'array') return (value as unknown[]).map((item, index) => [String(index), item] as [string, unknown]);
  return [];
}

function buildTree(root: unknown): void {
  const collected: TreeRow[] = [];
  let cut = false;

  const walk = (value: unknown, path: string, name: string, depth: number): void => {
    if (collected.length >= MAX_NODES) {
      cut = true;
      return;
    }
    const kind = kindOf(value);
    const entries = depth >= MAX_DEPTH ? [] : entriesOf(value, kind);
    collected.push({
      path,
      name,
      depth,
      kind,
      value,
      childCount: entries.length,
      hasChildren: entries.length > 0,
      preview: previewOf(value, kind),
    });
    for (const [key, child] of entries) {
      walk(child, `${path}.${key}`, key, depth + 1);
      if (collected.length >= MAX_NODES) {
        cut = true;
        return;
      }
    }
  };

  walk(root, 'data', 'data', 0);
  rows.value = collected;
  truncated.value = cut;

  const next = new Set<string>();
  if (props.preserveExpanded && expanded.value.size > 0) {
    // 编辑场景：数据每次改动都重建树，沿用上一轮展开集合，避免输入时节点被收起
    const stillValid = new Set(collected.filter((r) => r.hasChildren).map((r) => r.path));
    for (const p of expanded.value) if (stillValid.has(p)) next.add(p);
    // 新出现的容器节点默认展开（小 JSON），大 JSON 只保持已展开项
    if (collected.length <= COLLAPSE_OVER) {
      for (const row of collected) if (row.hasChildren) next.add(row.path);
    }
  } else if (collected.length <= COLLAPSE_OVER) {
    for (const row of collected) {
      if (row.hasChildren) next.add(row.path);
    }
  } else {
    // 大 JSON 只展开根节点，其余按需点开
    next.add('data');
  }
  expanded.value = next;
}

watch(
  () => props.data,
  (next) => buildTree(next),
  { immediate: true },
);

const visibleRows = computed<TreeRow[]>(() => {
  const open = expanded.value;
  const out: TreeRow[] = [];
  let hiddenDepth = -1;
  for (const row of rows.value) {
    if (hiddenDepth >= 0 && row.depth > hiddenDepth) continue;
    hiddenDepth = -1;
    out.push(row);
    if (row.hasChildren && !open.has(row.path)) hiddenDepth = row.depth;
  }
  return out;
});

function isExpanded(path: string): boolean {
  return expanded.value.has(path);
}

function toggle(path: string): void {
  const next = new Set(expanded.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  expanded.value = next;
}

function onRowClick(row: TreeRow): void {
  // 可编辑模式：任意节点（含容器）都能选中，容器展开/折叠交给独立箭头按钮
  if (props.editable) {
    emit('select', row.path, row.value);
    return;
  }
  if (row.hasChildren) {
    toggle(row.path);
    return;
  }
  emit('select', row.path, row.value);
}

function onCaretClick(row: TreeRow): void {
  if (row.hasChildren) toggle(row.path);
}
</script>

<template>
  <div class="json-tree">
    <div v-if="truncated" class="tree-hint">{{ t('rewriteTools.treeTooLarge') }}</div>
    <div v-if="rows.length === 0" class="tree-empty">{{ t('rewriteTools.treeEmpty') }}</div>
    <div
      v-for="row in visibleRows"
      :key="row.path"
      class="tree-row"
      :class="{ 'is-selected': row.path === props.selectedPath, 'is-leaf': !row.hasChildren }"
      :style="{ paddingLeft: `${row.depth * 14 + 8}px` }"
      @click="onRowClick(row)"
    >
      <span
        class="caret"
        :class="{ hidden: !row.hasChildren, 'caret--btn': editable }"
        :role="editable && row.hasChildren ? 'button' : undefined"
        :title="editable && row.hasChildren ? (isExpanded(row.path) ? '折叠' : '展开') : undefined"
        @click.stop="editable ? onCaretClick(row) : undefined"
      >{{ isExpanded(row.path) ? '▾' : '▸' }}</span>
      <span class="key" :title="row.path">{{ row.name }}</span>
      <span class="badge" :class="`badge--${row.kind}`">{{ row.kind }}</span>
      <span v-if="!row.hasChildren" class="val">{{ row.preview }}</span>
      <span v-else class="count">{{ row.childCount }}</span>
    </div>
  </div>
</template>

<style scoped>
.json-tree {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  padding: var(--sp-2) 0;
  max-height: 420px;
  overflow: auto;
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--text-sm);
}
.tree-hint {
  padding: var(--sp-2) var(--sp-3);
  color: var(--warn);
  font-size: var(--text-xs);
  border-bottom: 1px dashed var(--line);
  margin-bottom: 4px;
}
.tree-empty {
  padding: var(--sp-4) var(--sp-3);
  color: var(--muted);
  font-size: var(--text-sm);
}
.tree-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 2px var(--sp-3) 2px 0;
  cursor: pointer;
  white-space: nowrap;
  border-left: 2px solid transparent;
}
.tree-row:hover {
  background: var(--accent-8);
}
.tree-row.is-selected {
  background: var(--accent-16);
  border-left-color: var(--accent);
}
.caret {
  width: 12px;
  flex: none;
  color: var(--muted);
  font-size: var(--text-2xs);
}
.caret.hidden {
  visibility: hidden;
}
.caret.caret--btn:not(.hidden) {
  cursor: pointer;
  color: var(--accent);
  font-size: var(--text-sm);
  user-select: none;
}
.caret.caret--btn:not(.hidden):hover {
  color: var(--ink);
}
.key {
  color: var(--ink);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 40%;
}
.val {
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.9;
}
.count {
  color: var(--muted);
  font-size: var(--text-xs);
}
.badge {
  font-size: var(--text-2xs);
  line-height: 1;
  padding: 2px var(--sp-1);
  border-radius: 5px;
  border: 1px solid var(--line);
  color: var(--muted);
  flex: none;
}
.badge--string {
  color: #0f9d6b;
  border-color: color-mix(in srgb, #0f9d6b 35%, transparent);
}
.badge--number {
  color: #2f5cf6;
  border-color: color-mix(in srgb, #2f5cf6 35%, transparent);
}
.badge--boolean {
  color: #b45309;
  border-color: color-mix(in srgb, #b45309 35%, transparent);
}
.badge--null {
  color: var(--muted);
}
.badge--array,
.badge--object {
  color: var(--ink-2);
}
</style>
