<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { NInput, NModal, NRadio, NRadioGroup } from 'naive-ui';
import { ElMessage } from '../../ui/feedback';
import { generateRewriteStep, ruleJsonSample } from '../../api';
import { t } from '../../i18n';
import { useIsMobile } from '../../composables/useMedia';
import JsonTreeView from './JsonTreeView.vue';

/** 生成改写步骤弹窗：左侧 JSON 树选路径，右侧填值并生成 step JSON */
const CodeEditor = defineAsyncComponent(() => import('../CodeEditor.vue'));

const props = defineProps<{ modelValue: boolean; ruleId: string }>();
const emit = defineEmits<{ 'update:modelValue': [boolean]; confirm: [string] }>();

const isMobile = useIsMobile();

/** 写回父组件的开关（el-dialog 需要可写 v-model） */
const open = computed<boolean>({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
});

const loading = ref(false);
const sampleError = ref('');
const sampleText = ref('');
const sampleData = ref<unknown>(null);
const sampleMeta = ref('');

const selectedPath = ref('');
const selectedValue = ref<unknown>(null);
const valueText = ref('');
const valueMode = ref<'literal' | 'type-preserve'>('literal');

const generating = ref(false);
const stepText = ref('');
const stepError = ref('');

function resetState(): void {
  sampleError.value = '';
  sampleText.value = '';
  sampleData.value = null;
  sampleMeta.value = '';
  selectedPath.value = '';
  selectedValue.value = null;
  valueText.value = '';
  valueMode.value = 'literal';
  stepText.value = '';
  stepError.value = '';
}

async function loadSample(): Promise<void> {
  resetState();
  if (!props.ruleId) {
    sampleError.value = t('rewriteTools.needSavedRule');
    return;
  }
  loading.value = true;
  try {
    const sample = await ruleJsonSample(props.ruleId);
    if (!sample.ok || !sample.body) {
      sampleError.value = t('rewriteTools.sampleMissing');
      return;
    }
    sampleText.value = sample.body;
    sampleData.value = JSON.parse(sample.body) as unknown;
    sampleMeta.value = sample.capturedAt ? `${t('rewriteTools.sampleMeta')} · ${sample.capturedAt}` : t('rewriteTools.sampleMeta');
  } catch (e) {
    sampleError.value = e instanceof Error ? e.message : t('common.failed');
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) void loadSample();
  },
);

function onSelect(path: string, value: unknown): void {
  selectedPath.value = path;
  selectedValue.value = value;
  stepError.value = '';
  // 只对基本类型预填，对象/数组留给用户自己写（避免生成非法 JSON）
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    valueText.value = typeof value === 'string' ? value : String(value);
  }
}

async function generate(): Promise<void> {
  if (!selectedPath.value) {
    ElMessage.warning(t('rewriteTools.noPath'));
    return;
  }
  if (valueText.value.trim() === '') {
    ElMessage.warning(t('rewriteTools.noValue'));
    return;
  }
  generating.value = true;
  stepError.value = '';
  try {
    const result = await generateRewriteStep({
      jsonSample: sampleText.value,
      path: selectedPath.value,
      valueMode: valueMode.value,
      value: valueText.value,
    });
    if (!result.ok || !result.step) {
      stepError.value = result.error ?? t('rewriteTools.stepFailed');
      return;
    }
    stepText.value = result.step;
  } catch (e) {
    stepError.value = e instanceof Error ? e.message : t('rewriteTools.stepFailed');
  } finally {
    generating.value = false;
  }
}

function confirmAdd(): void {
  if (!stepText.value.trim()) {
    ElMessage.warning(t('rewriteTools.stepEmpty'));
    return;
  }
  emit('confirm', stepText.value);
  open.value = false;
}
</script>

<template>
  <NModal
    :show="open"
    preset="card"
    :title="t('rewriteTools.generate')"
    :style="{ width: isMobile ? '100%' : '940px', maxWidth: '96vw' }"
    :bordered="false"
    @update:show="open = $event"
  >
    <div v-if="loading" class="hint">{{ t('rewriteTools.sampleLoading') }}</div>

    <div v-else-if="sampleError" class="empty-state">
      <p class="hint hint--warn">{{ sampleError }}</p>
    </div>

    <div v-else class="picker">
      <section class="pane">
        <div class="pane-head">
          <span class="pane-title">{{ t('rewriteTools.treeTitle') }}</span>
          <span class="hint ellipsis" :title="sampleMeta">{{ sampleMeta }}</span>
        </div>
        <JsonTreeView :data="sampleData" :selected-path="selectedPath" @select="onSelect" />
      </section>

      <section class="pane">
        <div class="field">
          <div class="label">{{ t('rewriteTools.path') }}</div>
          <NInput :value="selectedPath" readonly :placeholder="t('rewriteTools.pathPlaceholder')" />
        </div>
        <div class="field">
          <div class="label">{{ t('rewriteTools.value') }}</div>
          <NInput v-model:value="valueText" :placeholder="t('rewriteTools.value')" />
          <div class="hint">当前值：{{ selectedValue === null ? 'null' : JSON.stringify(selectedValue) }}</div>
        </div>
        <div class="field">
          <div class="label">{{ t('rewriteTools.valueMode') }}</div>
          <NRadioGroup v-model:value="valueMode">
            <NRadio value="literal">{{ t('rewriteTools.modeLiteral') }}</NRadio>
            <NRadio value="type-preserve">{{ t('rewriteTools.modePreserve') }}</NRadio>
          </NRadioGroup>
        </div>
        <button class="btn btn--primary btn--sm" :disabled="generating" type="button" @click="generate">
          {{ generating ? t('common.loading') : t('rewriteTools.generateStep') }}
        </button>

        <div class="field">
          <div class="label">{{ t('rewriteTools.stepResult') }}</div>
          <p v-if="stepError" class="hint hint--warn">{{ stepError }}</p>
          <CodeEditor v-model="stepText" language="json" :min-height="110" :max-height="240" />
        </div>
      </section>
    </div>

    <template #footer>
      <div class="row">
        <span class="grow"></span>
        <button class="btn" type="button" @click="open = false">{{ t('common.cancel') }}</button>
        <button class="btn btn--primary" type="button" :disabled="!stepText" @click="confirmAdd">
          {{ t('rewriteTools.confirmAdd') }}
        </button>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.picker {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
  gap: var(--sp-5);
  align-items: start;
}
.pane {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  min-width: 0;
}
.pane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--sp-3);
}
.pane-title {
  font-size: var(--text-md);
  font-weight: 650;
  color: var(--ink);
}
.empty-state {
  padding: var(--sp-6) var(--sp-2);
}
.field > .label {
  display: block;
  margin-bottom: 6px;
}
.hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.55;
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
@media (max-width: 899px) {
  .picker {
    grid-template-columns: 1fr;
  }
}
</style>
