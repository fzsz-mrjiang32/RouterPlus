<script setup lang="ts">
/**
 * 配置恢复弹窗（Q14）。
 *
 * 三步：选加密信封 + 输入口令 → previewConfigImport 差异预览 → 二次确认 importConfig。
 * 口令只存在于组件内存，关闭弹窗即清空；差异值由后端类别化，不含敏感明文。
 */
import { computed, ref, watch } from 'vue';
import { NModal, NInput } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import { importConfig, previewConfigImport } from '../api';
import { t } from '../i18n';
import { formatTime } from '../utils/time';
import type { ConfigDiff } from '../types';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  imported: [diff: ConfigDiff];
}>();

const passphrase = ref('');
const payload = ref('');
const fileName = ref('');
const diff = ref<ConfigDiff | null>(null);
const onlyChanged = ref(true);
const busy = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const RESTART_FIELDS = ['consolePath', 'consoleEnabled', 'consolePort', 'cookieSecure'];

const changedCount = computed(() => diff.value?.changes.filter((c) => c.changed).length ?? 0);
const visibleChanges = computed(() =>
  onlyChanged.value ? (diff.value?.changes.filter((c) => c.changed) ?? []) : (diff.value?.changes ?? []),
);
const needsRestart = computed(() =>
  diff.value?.changes.some((c) => c.changed && RESTART_FIELDS.includes(c.field)) ?? false,
);

function reset(): void {
  passphrase.value = '';
  payload.value = '';
  fileName.value = '';
  diff.value = null;
  onlyChanged.value = true;
  busy.value = false;
}

function close(): void {
  emit('update:modelValue', false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) reset();
  },
);

function pickFile(): void {
  fileInput.value?.click();
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  input.value = '';
  if (!file) return;
  if (!/\.json$/i.test(file.name)) {
    ElMessage.warning(t('config.fileInvalid'));
    return;
  }
  try {
    payload.value = await file.text();
    fileName.value = file.name;
    diff.value = null;
  } catch {
    ElMessage.error(t('common.failed'));
  }
}

function validate(): boolean {
  if (passphrase.value.length < 8) {
    ElMessage.warning(t('config.passphraseShort'));
    return false;
  }
  if (!payload.value.trim()) {
    ElMessage.warning(t('config.noFile'));
    return false;
  }
  return true;
}

async function preview(): Promise<void> {
  if (!validate()) return;
  busy.value = true;
  try {
    diff.value = await previewConfigImport(passphrase.value, payload.value);
  } catch (e) {
    diff.value = null;
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = false;
  }
}

async function confirm(): Promise<void> {
  if (!validate() || !diff.value) return;
  try {
    await ElMessageBox.confirm(t('config.confirmImport'), t('config.importBtn'), {
      type: 'warning',
      confirmButtonText: t('config.importBtn'),
      cancelButtonText: t('common.cancel'),
    });
  } catch {
    return;
  }
  busy.value = true;
  try {
    const result = await importConfig(passphrase.value, payload.value, true);
    ElMessage.success(t('config.importDone'));
    if (needsRestart.value) ElMessage.warning(t('config.restartHint'));
    diff.value = result;
    emit('imported', result);
    close();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <NModal
    :show="modelValue"
    preset="card"
    :title="t('config.importSection')"
    :style="{ width: 'min(720px, 96vw)', maxWidth: '96vw' }"
    :bordered="false"
    @update:show="close"
  >
    <p class="desc">{{ t('config.importDesc') }}</p>

    <div class="field">
      <div class="label">{{ t('config.importFile') }}</div>
      <div class="file-row">
        <button class="btn btn--sm" type="button" @click="pickFile">{{ t('config.chooseFile') }}</button>
        <span class="file-name mono" :class="{ muted: !fileName }">{{ fileName || t('config.noFile') }}</span>
      </div>
      <input ref="fileInput" class="hidden-file" type="file" accept=".json,application/json" @change="onFileChange" />
    </div>

    <div class="field">
      <div class="label">{{ t('config.passphrase') }}</div>
      <NInput v-model:value="passphrase" type="password" show-password-on="click" autocomplete="off" />
      <div class="hint">{{ t('config.passphraseHint') }}</div>
    </div>

    <div class="pane-actions">
      <button class="btn btn--primary" type="button" :disabled="busy" @click="preview">
        {{ busy && !diff ? t('common.loading') : t('config.previewBtn') }}
      </button>
    </div>

    <template v-if="diff">
      <div class="diff-head">
        <div class="diff-title">{{ t('config.diffTitle') }}</div>
        <span class="pill">{{ t('config.diffCount', { n: changedCount }) }}</span>
        <label class="filter-check">
          <input v-model="onlyChanged" type="checkbox" />
          {{ t('config.diffOnlyChanged') }}
        </label>
      </div>
      <div class="diff-meta mono">
        <span>{{ t('config.diffVersion') }}: {{ diff.version }}</span>
        <span>{{ t('config.diffExportedAt') }}: {{ formatTime(diff.exportedAt) }}</span>
      </div>

      <div v-if="visibleChanges.length === 0" class="empty">{{ t('config.diffNoChanges') }}</div>
      <div v-else class="diff-wrap">
        <table class="diff-table">
          <thead>
            <tr>
              <th>{{ t('config.diffField') }}</th>
              <th>{{ t('config.diffCurrent') }}</th>
              <th>{{ t('config.diffIncoming') }}</th>
              <th>{{ t('config.diffChanged') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="change in visibleChanges" :key="change.field" :class="{ changed: change.changed }">
              <td class="mono">{{ change.field }}</td>
              <td class="mono ellipsis" :title="change.current">{{ change.current }}</td>
              <td class="mono ellipsis" :title="change.incoming">{{ change.incoming }}</td>
              <td>
                <span class="pill" :class="change.changed ? 'pill--warn' : ''">
                  {{ change.changed ? t('config.diffChanged') : t('config.diffUnchanged') }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="needsRestart" class="foot-hint warn">{{ t('config.restartHint') }}</p>
    </template>

    <template #footer>
      <div class="foot">
        <button class="btn" type="button" @click="close">{{ t('common.cancel') }}</button>
        <span class="grow"></span>
        <button class="btn btn--primary" type="button" :disabled="!diff || busy" @click="confirm">
          {{ busy && diff ? t('common.loading') : t('config.importBtn') }}
        </button>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.desc {
  margin: 0 0 14px;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--muted);
}
.field {
  margin-bottom: 12px;
}
.label {
  margin-bottom: 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.file-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  min-width: 0;
}
.file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.hidden-file {
  display: none;
}
.hint {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--muted);
}
.pane-actions {
  margin: 12px 0;
}
.diff-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 16px;
  padding-top: var(--sp-4);
  border-top: 1px solid var(--line);
}
.diff-title {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--ink);
}
.filter-check {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-1);
  font-size: var(--text-xs);
  color: var(--muted);
  cursor: pointer;
}
.filter-check input {
  accent-color: var(--accent);
}
.diff-meta {
  display: flex;
  gap: var(--sp-4);
  flex-wrap: wrap;
  margin: 8px 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.diff-wrap {
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
}
.diff-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-xs);
}
.diff-table th,
.diff-table td {
  padding: var(--sp-2) var(--sp-2);
  text-align: left;
  border-bottom: 1px solid var(--line-soft);
}
.diff-table th {
  position: sticky;
  top: 0;
  background: var(--field);
  color: var(--muted);
  font-weight: 600;
}
.diff-table tr.changed td {
  background: color-mix(in srgb, var(--warn) 5%, var(--surface));
}
.ellipsis {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.empty {
  padding: var(--sp-5);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
.foot-hint {
  margin: 10px 0 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.foot-hint.warn {
  color: var(--warn);
}
.foot {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.grow {
  flex: 1;
}
.muted {
  color: var(--muted);
}
</style>
