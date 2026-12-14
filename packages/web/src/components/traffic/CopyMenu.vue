<script setup lang="ts">
import { computed } from 'vue';
import { NDropdown } from 'naive-ui';
import { ElMessage } from '../../ui/feedback';
import LucideIcon from '../LucideIcon.vue';
import { copyText } from '../../api';
import { t } from '../../i18n';
import { COPY_FORMATS, generateCopy, redactHeaders, type CopyFormatKey } from '../../utils/copy-formats';
import type { HeaderPair, TrafficRow } from '../../types';

/**
 * Chrome DevTools 风格的「复制为」下拉：cURL / Node fetch / JS fetch / Python requests。
 * 未解锁的隐私头用 <redacted> 占位（Q4 / Q10），解锁态由父级逐字段维护。
 */
const props = withDefaults(
  defineProps<{
    row: TrafficRow | null;
    headers?: HeaderPair[];
    unlockedKeys?: string[];
    /** 本地编辑后的请求体草稿；提供时优先复制草稿 */
    bodyOverride?: string | null;
  }>(),
  { headers: () => [], unlockedKeys: () => [], bodyOverride: null },
);

const absoluteUrl = computed(() => {
  const row = props.row;
  if (!row) return '';
  const path = row.path.startsWith('/') ? row.path : `/${row.path}`;
  const query = row.query ? `?${row.query}` : '';
  return `${location.origin}${path}${query}`;
});

/** Naive UI 下拉选项：label 跟随语言，key 即复制格式 */
const dropdownOptions = computed(() =>
  COPY_FORMATS.map((item) => ({ label: t(item.labelKey), key: item.key })),
);

function onCommand(command: string | number): void {
  const key = String(command);
  const row = props.row;
  if (!row) return;
  const format = key as CopyFormatKey;
  const code = generateCopy(format, {
    method: row.method.toUpperCase(),
    url: absoluteUrl.value,
    headers: redactHeaders(props.headers, props.unlockedKeys),
    body: props.bodyOverride === null ? row.reqBody : props.bodyOverride,
  });
  void copyText(code).then(() => ElMessage.success(t('common.copied')));
}
</script>

<template>
  <NDropdown trigger="click" :options="dropdownOptions" @select="onCommand">
    <!-- F10.2：触发按钮图标化（图标 + 展开箭头），aria/title 保留「复制为」文案 -->
    <button class="btn btn--sm copy-trigger" type="button" :title="t('traffic.copyAs')" :aria-label="t('traffic.copyAs')">
      <LucideIcon name="copy" :size="13" />
      <LucideIcon name="chevron-down" :size="11" />
    </button>
  </NDropdown>
</template>

<style scoped>
.copy-trigger {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
</style>
