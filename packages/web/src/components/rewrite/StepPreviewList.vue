<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue';
import { ElMessage } from '../../ui/feedback';
import { previewRewrite, ruleJsonSample } from '../../api';
import { t } from '../../i18n';
import LucideIcon from '../LucideIcon.vue';

/**
 * 改写步骤列表 + 整组预览。
 *
 * - steps 是 rewriteSteps 的 JSON 文本，组件只负责增删/排序，不改语义；
 * - 预览复用服务端 previewRewrite（与真实执行同一实现），样例同样来自真实流量。
 */
const CodeViewer = defineAsyncComponent(() => import('../CodeViewer.vue'));

const props = defineProps<{ ruleId: string; steps: string }>();
const emit = defineEmits<{ 'update:steps': [string] }>();

interface StepRow {
  op: string;
  summary: string;
}

const parseResult = computed<{ ok: boolean; list: unknown[] }>(() => {
  const text = (props.steps ?? '').trim();
  if (!text) return { ok: true, list: [] };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return { ok: false, list: [] };
    return { ok: true, list: parsed };
  } catch {
    return { ok: false, list: [] };
  }
});

function short(value: unknown): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value) ?? '';
    } catch {
      text = '';
    }
  }
  return text.length > 48 ? `${text.slice(0, 48)}…` : text;
}

function toRow(step: unknown): StepRow {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { op: '?', summary: short(step) };
  }
  const obj = step as Record<string, unknown>;
  const op = typeof obj.op === 'string' && obj.op ? obj.op : '?';
  const parts: string[] = [];
  if (typeof obj.path === 'string' && obj.path) parts.push(obj.path);
  if ('value' in obj) parts.push(`= ${short(obj.value)}`);
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'op' || key === 'path' || key === 'value') continue;
    parts.push(`${key}: ${short(value)}`);
  }
  return { op, summary: parts.join(' · ') || '—' };
}

const rows = computed<StepRow[]>(() => parseResult.value.list.map((step) => toRow(step)));

function write(next: unknown[]): void {
  emit('update:steps', JSON.stringify(next));
}

function removeStep(index: number): void {
  const next = [...parseResult.value.list];
  next.splice(index, 1);
  write(next);
}

function move(index: number, direction: -1 | 1): void {
  const target = index + direction;
  const list = parseResult.value.list;
  if (target < 0 || target >= list.length) return;
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  write(next);
}

const previewing = ref(false);
const previewText = ref('');
const previewError = ref('');
const previewCount = ref(0);

async function preview(): Promise<void> {
  if (!props.ruleId) {
    ElMessage.warning(t('rewriteTools.needSavedRule'));
    return;
  }
  previewing.value = true;
  previewError.value = '';
  try {
    const sample = await ruleJsonSample(props.ruleId);
    if (!sample.ok || !sample.body) {
      previewError.value = t('rewriteTools.sampleMissing');
      return;
    }
    const result = await previewRewrite(props.ruleId, sample.body);
    if (!result.ok || !result.after) {
      previewError.value = result.error ?? t('rewriteTools.previewEmpty');
      return;
    }
    previewText.value = result.after;
    previewCount.value = result.stepsApplied ?? 0;
  } catch (e) {
    previewError.value = e instanceof Error ? e.message : t('common.failed');
  } finally {
    previewing.value = false;
  }
}
</script>

<template>
  <div class="step-list">
    <!-- 左：步骤列表；右：改写后预览（只读） -->
    <div class="col col--list">
      <div class="list-head">
        <span class="list-title">{{ t('rewriteTools.stepsTitle') }}</span>
        <span class="muted mono">{{ rows.length }}</span>
        <span class="grow"></span>
        <button class="btn btn--sm" type="button" :disabled="previewing || !ruleId" @click="preview">
          {{ previewing ? t('common.loading') : t('rewriteTools.preview') }}
        </button>
      </div>

      <p v-if="!parseResult.ok" class="hint hint--warn">{{ t('rewriteTools.invalidSteps') }}</p>
      <p v-else-if="rows.length === 0" class="hint">{{ t('rewriteTools.stepsEmpty') }}</p>

      <ol v-else class="steps">
        <li v-for="(row, index) in rows" :key="`${index}-${row.op}`" class="step">
          <span class="idx mono">{{ index + 1 }}</span>
          <span class="op">{{ row.op }}</span>
          <span class="summary mono ellipsis" :title="row.summary">{{ row.summary }}</span>
          <span class="ops">
            <button class="icon-btn" type="button" :disabled="index === 0" :title="t('rewriteTools.moveUp')" @click="move(index, -1)">
              <LucideIcon name="chevron-up" :size="13" />
            </button>
            <button
              class="icon-btn"
              type="button"
              :disabled="index === rows.length - 1"
              :title="t('rewriteTools.moveDown')"
              @click="move(index, 1)"
            >
              <LucideIcon name="chevron-down" :size="13" />
            </button>
            <button class="icon-btn" type="button" :title="t('rewriteTools.deleteStep')" @click="removeStep(index)">
              <LucideIcon name="x" :size="13" />
            </button>
          </span>
        </li>
      </ol>
    </div>

    <div class="col col--preview">
      <div class="preview-head">
        <span class="list-title">{{ t('rewriteTools.previewAfter') }}</span>
        <span v-if="previewCount > 0" class="muted mono">{{ t('rewriteTools.previewSteps', { n: previewCount }) }}</span>
      </div>
      <p v-if="previewError" class="hint hint--warn">{{ previewError }}</p>
      <p v-else-if="!previewText" class="hint">{{ t('rewriteTools.previewEmpty') }}</p>
      <CodeViewer v-else :value="previewText" language="json" :min-height="160" :max-height="320" />
    </div>
  </div>
</template>

<style scoped>
.step-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--sp-4);
  align-items: start;
}
.col {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-width: 0;
}
@media (max-width: 899px) {
  .step-list {
    grid-template-columns: 1fr;
  }
}
.list-head,
.preview-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.list-title {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--ink);
}
.steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.step {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  min-width: 0;
}
.idx {
  width: 16px;
  color: var(--muted);
  font-size: var(--text-xs);
  flex: none;
}
.op {
  flex: none;
  font-size: var(--text-2xs);
  padding: 2px var(--sp-2);
  border-radius: 6px;
  background: var(--accent-16);
  color: var(--accent);
  font-weight: 650;
}
.summary {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.ops {
  display: flex;
  gap: var(--sp-1);
  flex: none;
}
.icon-btn {
  appearance: none;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  width: 24px;
  height: 24px;
  border-radius: 7px;
  cursor: pointer;
  font-size: var(--text-xs);
  line-height: 1;
}
.icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.icon-btn:not(:disabled):hover {
  color: var(--ink);
  border-color: var(--muted);
}
.hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.hint--warn {
  color: var(--warn);
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
