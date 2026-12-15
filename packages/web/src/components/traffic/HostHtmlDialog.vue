<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { NButton, NInput, NInputNumber, NModal } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../../ui/feedback';
import { ApiError, createHtmlHostRule } from '../../api';
import { t } from '../../i18n';

/** F1.11：上传 HTML + 填写路径 → 一键生成「HTML托管」规则组和路径规则。 */
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [boolean] }>();

const router = useRouter();
const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
});

const fileName = ref('');
const base64 = ref('');
const path = ref('');
const status = ref(200);
const saving = ref(false);

function pickFile(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const text = String(reader.result ?? '');
    base64.value = text.includes(',') ? text.slice(text.indexOf(',') + 1) : '';
    fileName.value = file.name;
  };
  reader.readAsDataURL(file);
}

function isConflict(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return /conflict|冲突|已存在|already exists/i.test(error.message);
}

async function submit(overwrite = false): Promise<void> {
  const cleanPath = path.value.trim().replace(/^\/+/, '');
  if (!base64.value || !fileName.value || !cleanPath) {
    ElMessage.warning(t('hostHtml.invalid'));
    return;
  }
  saving.value = true;
  try {
    await createHtmlHostRule({
      filename: fileName.value,
      base64: base64.value,
      path: cleanPath,
      status: status.value,
      overwrite,
    });
    ElMessage.success(t('hostHtml.created'));
    visible.value = false;
    await router.push('/rules');
  } catch (e) {
    if (!overwrite && isConflict(e)) {
      try {
        await ElMessageBox.confirm(t('hostHtml.conflict'), t('hostHtml.title'), { type: 'warning' });
        await submit(true);
      } catch {
        /* 用户取消覆盖：保持弹窗，允许改路径重试 */
      }
      return;
    }
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

watch(visible, (open) => {
  if (open) return;
  fileName.value = '';
  base64.value = '';
  path.value = '';
  status.value = 200;
});
</script>

<template>
  <NModal
    :show="visible"
    preset="card"
    :title="t('hostHtml.title')"
    :style="{ width: 'min(420px, 94vw)' }"
    :bordered="false"
    @update:show="visible = $event"
  >
    <p class="host-desc">{{ t('hostHtml.desc') }}</p>
    <label class="host-label">{{ t('hostHtml.file') }}</label>
    <div class="host-file">
      <label class="btn btn--sm host-choose">
        {{ t('hostHtml.chooseFile') }}
        <input type="file" accept=".html,.htm,text/html" @change="pickFile" />
      </label>
      <span class="mono muted host-filename">{{ fileName || '—' }}</span>
    </div>
    <label class="host-label">{{ t('hostHtml.path') }}</label>
    <NInput v-model:value="path" :placeholder="t('hostHtml.pathPlaceholder')" />
    <label class="host-label">{{ t('hostHtml.status') }}</label>
    <NInputNumber v-model:value="status" :min="100" :max="599" />
    <template #footer>
      <NButton @click="visible = false">{{ t('common.cancel') }}</NButton>
      <NButton type="primary" :loading="saving" @click="submit()">{{ t('hostHtml.submit') }}</NButton>
    </template>
  </NModal>
</template>

<style scoped>
.host-desc {
  margin: 0 0 12px;
  font-size: var(--text-sm);
  color: var(--muted);
}
.host-label {
  display: block;
  margin: 12px 0 5px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.host-file {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}
.host-choose {
  position: relative;
  overflow: hidden;
  cursor: pointer;
}
.host-choose input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}
.host-filename {
  min-width: 0;
  font-size: var(--text-xs);
  word-break: break-all;
}
</style>
