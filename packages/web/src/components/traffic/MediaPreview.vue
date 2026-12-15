<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import LucideIcon from '../LucideIcon.vue';
import { withBase } from '../../base';
import { t } from '../../i18n';

/** Q11：有原始字节才内联预览；无字节明确降级，不伪造空媒体。 */
const props = withDefaults(
  defineProps<{
    trafficId: string;
    contentType: string | null | undefined;
    /** 实际响应字节数；null/undefined 表示未知 */
    size: number | null | undefined;
  }>(),
  {},
);

type MediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'none';

const kind = computed<MediaKind>(() => {
  const ct = String(props.contentType ?? '').toLowerCase().split(';')[0].trim();
  if (!ct) return 'none';
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct === 'application/pdf') return 'pdf';
  return 'none';
});

const hasBytes = computed(() => typeof props.size === 'number' && Number.isFinite(props.size) && props.size > 0);
const canPreview = computed(() => kind.value !== 'none' && hasBytes.value);

const open = ref(false);
const failed = ref(false);

/** 只在用户主动展开时把 src 挂到 DOM 上，避免打开详情即拉取大文件。 */
const src = computed(() => {
  if (!open.value || !canPreview.value) return '';
  return withBase(`/raw/${encodeURIComponent(props.trafficId)}?inline=1`);
});

const labelKey = computed(() => `media.${kind.value}`);

watch(
  () => [props.trafficId, props.contentType, props.size] as const,
  () => {
    open.value = false;
    failed.value = false;
  },
);
</script>

<template>
  <div v-if="kind !== 'none'" class="media">
    <button class="media-head" type="button" @click="open = !open">
      <span class="label">{{ t('media.preview') }} · {{ t(labelKey) }}</span>
      <span class="grow"></span>
      <span class="mono muted">{{ hasBytes ? t('media.preview') : t('media.noBytes') }}</span>
      <LucideIcon class="chev" :class="{ open }" name="chevron-down" :size="13" />
    </button>
    <div v-if="open" class="media-body">
      <div v-if="!hasBytes" class="mono muted media-fallback">{{ t('media.noBytes') }}</div>
      <div v-else-if="failed" class="mono muted media-fallback">{{ t('media.failed') }}</div>
      <img v-else-if="kind === 'image'" class="media-img" :src="src" :alt="t('media.image')" @error="failed = true" />
      <video v-else-if="kind === 'video'" class="media-video" :src="src" controls preload="none" @error="failed = true"></video>
      <audio v-else-if="kind === 'audio'" class="media-audio" :src="src" controls preload="none" @error="failed = true"></audio>
      <embed v-else-if="kind === 'pdf'" class="media-pdf" :src="src" type="application/pdf" />
      <div v-else class="mono muted media-fallback">{{ t('media.unsupported') }}</div>
    </div>
  </div>
</template>

<style scoped>
.media {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  overflow: hidden;
}
.media-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border: 0;
  background: var(--surface);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.media-head:hover {
  background: var(--hover-bg);
}
.chev {
  color: var(--muted);
  transition: transform 0.18s ease;
}
.chev.open {
  transform: rotate(180deg);
}
.media-body {
  padding: var(--sp-3);
  border-top: 1px solid var(--line-soft);
  background: var(--field);
}
.media-fallback {
  font-size: var(--text-xs);
  padding: var(--sp-3) var(--sp-1);
}
.media-img {
  display: block;
  max-width: 100%;
  max-height: 360px;
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
}
.media-video {
  display: block;
  width: 100%;
  max-height: 360px;
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
}
.media-audio {
  display: block;
  width: 100%;
}
.media-pdf {
  display: block;
  width: 100%;
  height: 420px;
  border: 0;
  border-radius: var(--ctl-radius-sm);
  background: var(--surface);
}
</style>
