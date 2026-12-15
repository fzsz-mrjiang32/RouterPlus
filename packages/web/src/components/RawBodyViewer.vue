<script setup lang="ts">
/**
 * F10.28 原文查看与下载。
 *
 * - 「查看原文」：走前端认证通道（authFetch Blob）取**未打码原始字节**；
 *   文本类原样展示；图片类直接预览；其他二进制给 hex 视图；
 *   >1MB 预览截断至前 64KB 并注明（完整内容仍可下载）。
 * - 「下载原文」：Blob 直下（浏览器触发保存，不再生成裸 URL）。
 * - 「复制短链」：createRawDownloadToken 生成 60s 一次性 token URL，
 *   外部下载器（无 HMAC 头）可直接用；裸 URL 直下已废除。
 * - 打开即记审计（markRawViewed），入口旁给出「含敏感信息」警示。
 */
import { computed, ref, watch } from 'vue';
import { NModal } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
import { downloadRaw, markRawViewed, rawDownloadUrl, copyText } from '../api';
import { t } from '../i18n';
import { hexDump, shortCt } from '../utils/traffic-display';
import type { TrafficRow } from '../types';

const props = defineProps<{ modelValue: boolean; row: TrafficRow | null; side?: 'req' | 'resp' }>();
const emit = defineEmits<{ 'update:modelValue': [boolean] }>();

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
});

const PREVIEW_LIMIT = 64 * 1024; // >1MB 时预览截断至前 64KB
const BIG_SIZE = 1024 * 1024;

const loading = ref(false);
const error = ref('');
const contentType = ref('');
const isImage = ref(false);
const isText = ref(false);
const imageSrc = ref('');
const rawText = ref('');
const truncated = ref(false);
const totalSize = ref(0);
/** 请求侧空体（GET 请求通常没有请求体） */
const reqEmpty = ref(false);
/** v2.0.0-a3：查看模式 = text(原文) / hex(十六进制)；二进制默认 hex，文本默认 text，可手动切换 */
type ViewMode = 'text' | 'hex';
const viewMode = ref<ViewMode>('text');
/** 原始字节（用于模式切换时重新渲染，不重复解码） */
const rawBytes = ref<Uint8Array>(new Uint8Array());

/** 内容类型 → 展示分支：图片 / 文本 / 二进制(hex) */
function classify(ct: string): 'image' | 'text' | 'binary' {
  const lower = (ct || '').toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('csv') ||
    lower.includes('yaml') ||
    lower.includes('x-www-form-urlencoded')
  ) {
    return 'text';
  }
  return 'binary';
}

async function load(): Promise<void> {
  const row = props.row;
  if (!row?.id) return;
  loading.value = true;
  error.value = '';
  imageSrc.value = '';
  rawText.value = '';
  truncated.value = false;
  totalSize.value = 0;
  reqEmpty.value = false;
  contentType.value = '';
  try {
    void markRawViewed(row.id);
    const side = props.side === 'req' ? 'req' : 'resp';
    const { blob, contentType: ct } = await downloadRaw(row.id, side);
    contentType.value = ct;
    totalSize.value = blob.size;
    // 请求侧空体（GET 请求通常没有请求体）：直接给出说明，不再走分类渲染
    if (side === 'req' && blob.size === 0) {
      isText.value = true;
      rawText.value = '';
      reqEmpty.value = true;
      loading.value = false;
      return;
    }
    const kind = classify(ct);
    isImage.value = kind === 'image';
    isText.value = kind === 'text';
    const buf = await blob.arrayBuffer();
    const slice = buf.byteLength > PREVIEW_LIMIT ? buf.slice(0, PREVIEW_LIMIT) : buf;
    truncated.value = buf.byteLength > PREVIEW_LIMIT;
    rawBytes.value = new Uint8Array(slice);
    // v2.0.0-a3：文本默认 text 视图，二进制默认 hex 视图；两者都可手动切换
    viewMode.value = kind === 'text' ? 'text' : 'hex';
    if (kind === 'image') {
      imageSrc.value = URL.createObjectURL(new Blob([slice], { type: ct }));
    } else {
      rawText.value = new TextDecoder().decode(slice);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('common.failed');
  } finally {
    loading.value = false;
  }
}

/** v2.0.0-a3：视图模式决定展示内容——hex 时对原始字节做 hex dump，text 时原文 */
const displayText = computed<string>(() =>
  viewMode.value === 'hex' ? hexDump(rawBytes.value) : rawText.value,
);

watch(open, (v) => {
  if (v) void load();
});

function sizeLabel(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/* ---------------------------- 下载 / 短链 ---------------------------- */
const downloading = ref(false);
const linkBusy = ref(false);

async function doDownload(): Promise<void> {
  const row = props.row;
  if (!row?.id) return;
  downloading.value = true;
  try {
    const side = props.side === 'req' ? 'req' : 'resp';
    const { blob, filename } = await downloadRaw(row.id, side);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    ElMessage.success(t('raw.downloadDone'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    downloading.value = false;
  }
}

/** v0.10.0 D3/G11a：一键复制当前原文内容（textarea 只读，Ctrl+A 只选中内容本身） */
async function copyContent(): Promise<void> {
  const text = displayText.value ?? '';
  if (!text) {
    ElMessage.warning(t('common.empty'));
    return;
  }
  try {
    await copyText(text);
    ElMessage.success(t('common.copied'));
  } catch {
    ElMessage.error(t('raw.copyFailed'));
  }
}

async function copyShortLink(): Promise<void> {
  const row = props.row;
  if (!row?.id) return;
  linkBusy.value = true;
  try {
    const side = props.side === 'req' ? 'req' : 'resp';
    const url = await rawDownloadUrl(row.id, side);
    await copyText(url);
    ElMessage.success(t('raw.linkCopied'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    linkBusy.value = false;
  }
}
</script>

<template>
  <NModal
    :show="open"
    preset="card"
    :title="t('raw.title')"
    :style="{ width: 'min(760px, 96vw)', maxWidth: '96vw' }"
    :bordered="false"
    :mask-closable="false"
    @update:show="open = $event"
  >
    <template v-if="row">
      <!-- 敏感信息警示：原文始终未打码 -->
      <div class="warn-bar">{{ t('raw.sensitiveWarn') }}</div>

      <div class="meta mono muted">
        {{ row.method }} /{{ row.path }} · {{ shortCt(contentType) || t('common.none') }} ·
        {{ sizeLabel(totalSize) }}
        <span v-if="truncated" class="pill pill--warn">{{ t('raw.truncated') }}</span>
      </div>

      <div v-if="loading" class="mono muted loading">{{ t('common.loading') }}</div>
      <div v-else-if="error" class="mono muted loading">{{ error }}</div>

      <template v-else>
        <!-- 请求侧空体：GET 请求没有请求体，给出明确说明 -->
        <div v-if="reqEmpty" class="mono muted loading">{{ t('raw.reqEmpty') }}</div>
        <!-- 图片：直接预览 -->
        <div v-else-if="isImage" class="img-wrap">
          <img v-if="imageSrc" :src="imageSrc" :alt="t('raw.title')" />
          <div v-else class="mono muted">{{ t('raw.noPreview') }}</div>
        </div>
        <!-- v2.0.0-a3：文本/HEX 查看切换（二进制也可切回 text，文本可切 hex） -->
        <template v-else>
          <div class="viewer-bar">
            <div class="mode-switch">
              <button type="button" :class="{ on: viewMode === 'text' }" @click="viewMode = 'text'">
                {{ t('raw.textMode') }}
              </button>
              <button type="button" :class="{ on: viewMode === 'hex' }" @click="viewMode = 'hex'">
                {{ t('raw.hexMode') }}
              </button>
            </div>
            <span class="hint">{{ viewMode === 'hex' ? t('raw.binaryHint') : t('raw.textHint') }}</span>
          </div>
          <textarea class="raw-box mono" readonly wrap="off" :value="displayText || t('common.none')" spellcheck="false"></textarea>
        </template>
      </template>

      <div class="actions">
        <button class="btn btn--sm btn--primary" :disabled="isImage || !rawText" @click="copyContent">
          {{ t('raw.copyContent') }}
        </button>
        <button class="btn btn--sm" :disabled="downloading" @click="doDownload">
          {{ downloading ? t('common.loading') : t('raw.download') }}
        </button>
        <button class="btn btn--sm" :disabled="linkBusy" @click="copyShortLink">
          {{ linkBusy ? t('common.loading') : t('raw.copyLink') }}
        </button>
        <span class="hint-inline">{{ t('raw.linkHint') }}</span>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.warn-bar {
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--ctl-radius);
  background: color-mix(in srgb, var(--warn) 10%, var(--surface));
  border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
  color: var(--warn);
  font-size: var(--text-sm);
  margin-bottom: 10px;
}
.meta {
  font-size: var(--text-xs);
  margin-bottom: 10px;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.loading {
  padding: var(--sp-7);
  text-align: center;
  font-size: var(--text-sm);
}
.viewer-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.mode-switch {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 999px;
  overflow: hidden;
  flex: none;
}
.mode-switch button {
  appearance: none;
  border: 0;
  background: var(--surface);
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-xs);
  padding: var(--sp-1) var(--sp-3);
  cursor: pointer;
}
.mode-switch button.on {
  background: var(--accent-16);
  color: var(--accent);
  font-weight: 700;
}
.raw-box {
  display: block;
  width: 100%;
  box-sizing: border-box;
  max-height: 46vh;
  overflow: auto;
  margin: 0;
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  font-size: var(--text-xs);
  line-height: 1.5;
  white-space: pre;
  word-break: break-all;
  color: var(--ink-2);
  resize: vertical;
}
textarea.raw-box {
  font-family: inherit;
  outline: none;
}
.img-wrap {
  display: grid;
  place-items: center;
  max-height: 46vh;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  padding: var(--sp-3);
  overflow: auto;
}
.img-wrap img {
  max-width: 100%;
  max-height: 42vh;
  object-fit: contain;
}
.hint {
  font-size: var(--text-xs);
  color: var(--muted);
  margin-bottom: 8px;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 14px;
}
.hint-inline {
  font-size: var(--text-xs);
  color: var(--muted);
}
</style>
