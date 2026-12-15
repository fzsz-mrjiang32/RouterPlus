<script setup lang="ts">
import { ref, defineAsyncComponent } from 'vue';
import { NModal, NRadio, NRadioGroup } from 'naive-ui';
import { ElMessage } from '../../ui/feedback';
import { appendRewriteStep } from '../../api';
import { t } from '../../i18n';
import PathPickerDialog from './PathPickerDialog.vue';
import StepPreviewList from './StepPreviewList.vue';

const CodeEditor = defineAsyncComponent(() => import('../CodeEditor.vue'));

/**
 * "响应改写"标签页里的可视化工具：
 * 上方「从 JSON 样例生成规则」→ 弹窗选路径生成 step；
 * 下方步骤列表（增删/排序/预览）。
 *
 * 规则尚未保存（ruleId 为空）时只做本地拼接，保存规则时随 rewriteSteps 一起落库。
 */
const props = defineProps<{ ruleId: string; steps: string }>();
const emit = defineEmits<{ 'update:steps': [string]; appended: [] }>();

/** 与后端 rewriteSteps 上限保持一致 */
const MAX_STEPS = 20;

const pickerOpen = ref(false);

/** JS 脚本步骤录入（vm 沙箱，防手滑不防恶意；仅管理员可配规则） */
const scriptOpen = ref(false);
const scriptPhase = ref<'req' | 'res'>('res');
const scriptCode = ref(
  "// 可读 ctx.method/path/query/reqHeaders/resHeaders/resBody/resJson/user/clientIp/vars\n" +
    "// 可写 setHeader(dir,name,value) / removeHeader(dir,name) / setBody(text) / setVar(name,value)\n" +
    "setHeader('res', 'x-rewritten-by', 'script');",
);
const SCRIPT_EXAMPLE =
  "// 例：给 200 响应加标记头\nsetHeader('res', 'x-ok', String(ctx.resJson?.status));";

function addScriptStep(): void {
  if (!scriptCode.value.trim()) {
    ElMessage.warning(t('rewriteTools.scriptEmpty'));
    return;
  }
  if (scriptCode.value.length > 32 * 1024) {
    ElMessage.warning(t('rewriteTools.scriptTooLong'));
    return;
  }
  const step = JSON.stringify({ op: 'script', phase: scriptPhase.value, code: scriptCode.value });
  void onConfirm(step);
  scriptOpen.value = false;
}

function mergeStep(current: string, step: string): string {
  let list: unknown[] = [];
  try {
    const parsed = JSON.parse((current || '[]').trim()) as unknown;
    if (Array.isArray(parsed)) list = parsed;
  } catch {
    list = [];
  }
  let next: unknown;
  try {
    next = JSON.parse(step) as unknown;
  } catch {
    return current;
  }
  list.push(next);
  return JSON.stringify(list.slice(0, MAX_STEPS));
}

async function onConfirm(step: string): Promise<void> {
  const merged = mergeStep(props.steps, step);
  emit('update:steps', merged);
  pickerOpen.value = false;

  if (!props.ruleId) {
    ElMessage.success(t('rewriteTools.appendedLocal'));
    return;
  }
  try {
    await appendRewriteStep(props.ruleId, step, 'append');
    emit('appended');
    ElMessage.success(t('rewriteTools.appended'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

function onStepsChange(value: string): void {
  emit('update:steps', value);
}
</script>

<template>
  <div class="rw-tools">
    <div class="rw-head">
      <button class="btn btn--sm btn--primary" type="button" @click="pickerOpen = true">
        {{ t('rewriteTools.generate') }}
      </button>
      <button class="btn btn--sm" type="button" @click="scriptOpen = true">
        {{ t('rewriteTools.addScript') }}
      </button>
      <span v-if="!ruleId" class="hint">{{ t('rewriteTools.needSavedRule') }}</span>
      <span v-else class="hint">{{ t('rewriteTools.previewSavedOnly') }}</span>
    </div>

    <StepPreviewList :rule-id="ruleId" :steps="steps" @update:steps="onStepsChange" />

    <PathPickerDialog v-model="pickerOpen" :rule-id="ruleId" @confirm="onConfirm" />

    <NModal
      :show="scriptOpen"
      preset="card"
      :title="t('rewriteTools.addScript')"
      :style="{ width: 'min(720px, 96vw)' }"
      :bordered="false"
      @update:show="scriptOpen = $event"
    >
      <p class="hint">{{ t('rewriteTools.scriptHint') }}</p>
      <div class="script-phase">
        <span class="label">{{ t('rewriteTools.scriptPhase') }}</span>
        <NRadioGroup v-model:value="scriptPhase">
          <NRadio value="req">{{ t('rewriteTools.phaseReq') }}</NRadio>
          <NRadio value="res">{{ t('rewriteTools.phaseRes') }}</NRadio>
        </NRadioGroup>
      </div>
      <CodeEditor v-model="scriptCode" language="javascript" :min-height="240" :max-height="420" />
      <details class="script-example">
        <summary>{{ t('rewriteTools.scriptExample') }}</summary>
        <pre>{{ SCRIPT_EXAMPLE }}</pre>
      </details>
      <template #footer>
        <button class="btn" @click="scriptOpen = false">{{ t('common.cancel') }}</button>
        <button class="btn btn--primary" @click="addScriptStep">{{ t('rewriteTools.addBtn') }}</button>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.rw-tools {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.rw-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.script-phase {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin: 12px 0;
}
.script-phase .label {
  font-weight: 600;
}
.script-example {
  margin-top: 12px;
  font-size: var(--text-sm);
  color: var(--muted);
}
.script-example pre {
  margin: 8px 0 0;
  padding: var(--sp-3);
  border-radius: var(--ctl-radius-sm);
  background: rgba(128,128,128,.08);
  overflow-x: auto;
}
</style>
