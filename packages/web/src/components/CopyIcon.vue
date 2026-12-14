<script setup lang="ts">
/**
 * F10.2 复制按钮图标化：全站「复制」文字按钮统一替换为本图标按钮。
 * 保留 toast 反馈与 a11y（title + aria-label），深浅色主题下用 currentColor。
 */
import { ElMessage } from '../ui/feedback';
import LucideIcon from './LucideIcon.vue';
import { copyText } from '../api';
import { t } from '../i18n';

const props = withDefaults(
  defineProps<{
    /** 要复制的文本；空值时按钮禁用 */
    value: string | null | undefined;
    /** 自定义 aria/title 文案（缺省「复制」） */
    label?: string;
    /** 图标尺寸 */
    size?: number;
  }>(),
  { label: '', size: 14 },
);

async function onCopy(): Promise<void> {
  const value = props.value;
  if (!value) return;
  try {
    await copyText(value);
    ElMessage.success(t('common.copied'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}
</script>

<template>
  <button
    class="copy-icon"
    type="button"
    :title="label || t('common.copy')"
    :aria-label="label || t('common.copy')"
    :disabled="!value"
    @click.stop="onCopy"
  >
    <LucideIcon name="copy" :size="size" />
  </button>
</template>

<style scoped>
.copy-icon {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
  -webkit-tap-highlight-color: transparent;
}
.copy-icon:hover:not(:disabled) {
  background: var(--hover-bg, var(--field));
  color: var(--accent);
}
.copy-icon:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>
