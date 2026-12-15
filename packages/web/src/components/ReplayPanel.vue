<script setup lang="ts">
import { computed, defineAsyncComponent, reactive, ref, watch } from 'vue';
import { NInput, NModal, NSelect } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
// Monaco 按需加载（打开重放面板时才拉取）
const CodeEditor = defineAsyncComponent(() => import('./CodeEditor.vue'));
const CodeViewer = defineAsyncComponent(() => import('./CodeViewer.vue'));
import { replayHeaders, replayRequest } from '../api';
import CopyIcon from './CopyIcon.vue';
import { t } from '../i18n';
import { useIsMobile } from '../composables/useMedia';
import { formatMs } from '../utils/time';
import type { ReplayResult, TrafficRow } from '../types';

/**
 * 临时重放面板：预填原始请求，用户可改任意字段（method / path / query / headers / body）
 * 后直接发送 —— 这就是「mock 下一个请求 + 临时改字段」。
 */
const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    row: TrafficRow | null;
    /** 详情里编辑过的本地草稿：头/体优先用草稿预填，不写回历史 */
    draft?: { headers?: string; body?: string } | null;
  }>(),
  { draft: null },
);
const emit = defineEmits<{ 'update:modelValue': [boolean] }>();

const isMobile = useIsMobile();

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
});

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
const methodOptions = methods.map((m) => ({ label: m, value: m }));

/** 这些头由服务端重算，重放时不沿用 */
const SKIP_HEADERS = ['host', 'content-length', 'connection', 'accept-encoding'];

const form = reactive({
  method: 'GET',
  path: '',
  query: '',
  headers: '{}',
  body: '',
  bodyMode: 'raw' as 'raw' | 'json',
});

const sending = ref(false);
const result = ref<ReplayResult | null>(null);
const errorMsg = ref('');

const bodyLanguage = computed(() => (form.bodyMode === 'json' ? 'json' : 'plaintext'));

function prettyJson(text: string | null): string {
  if (!text) return '';
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function looksJson(text: string | null): boolean {
  if (!text) return false;
  const s = text.trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return false;
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

/** 本地草稿头覆盖远端预填头；解析失败时保持原预填，不让坏草稿打断重放。 */
function applyDraftHeaders(): void {
  const text = props.draft?.headers;
  if (typeof text !== 'string' || !text.trim()) return;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== null && value !== undefined) headers[key] = String(value);
    }
    form.headers = JSON.stringify(headers, null, 2);
  } catch {
    /* 草稿头尚未写完整，继续用原预填 */
  }
}

/** 打开时按当前流量预填（每次打开都重置结果，避免看到上一条的响应） */
async function prefill(row: TrafficRow): Promise<void> {
  form.method = row.method;
  form.path = row.path;
  form.query = row.query ?? '';
  const draftBody = typeof props.draft?.body === 'string' ? props.draft.body : null;
  form.body = draftBody ?? row.reqBody ?? '';
  form.bodyMode = looksJson(form.body) || (row.reqContentType ?? '').includes('json') ? 'json' : 'raw';
  if (form.bodyMode === 'json') form.body = prettyJson(form.body);
  result.value = null;
  errorMsg.value = '';

  // 先拿内存中的真实头（含 authorization 等），过期则退回脱敏头并提示补全
  try {
    const fetched = await replayHeaders(row.id);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(fetched.headers ?? {})) {
      if (SKIP_HEADERS.includes(k.toLowerCase()) || v === '***') continue;
      headers[k] = v;
    }
    form.headers = JSON.stringify(headers, null, 2);
    applyDraftHeaders();
    if (!fetched.complete) {
      errorMsg.value = t('replay.credentialsExpired');
      ElMessage.warning(errorMsg.value);
    }
  } catch {
    // 接口失败时退回流量记录里的脱敏头
    let headers: Record<string, string> = {};
    try {
      const parsed = JSON.parse(row.reqHeaders) as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        if (SKIP_HEADERS.includes(k.toLowerCase()) || v === '***') continue;
        headers[k] = v;
      }
    } catch {
      headers = {};
    }
    form.headers = JSON.stringify(headers, null, 2);
    applyDraftHeaders();
    errorMsg.value = t('replay.credentialsExpired');
  }
}

watch(
  () => visible.value,
  (open) => {
    if (open && props.row) void prefill(props.row);
  },
  { immediate: true },
);

watch(
  () => props.row,
  (row) => {
    if (visible.value && row) void prefill(row);
  },
);

async function send(): Promise<void> {
  if (!props.row) return;
  errorMsg.value = '';

  let headers: Record<string, string>;
  try {
    headers = form.headers.trim() ? (JSON.parse(form.headers) as Record<string, string>) : {};
  } catch {
    errorMsg.value = t('replay.headersInvalid');
    return;
  }

  sending.value = true;
  try {
    result.value = await replayRequest({
      trafficId: props.row.id,
      method: form.method,
      path: form.path.replace(/^\/+/, ''),
      query: form.query.replace(/^\?/, ''),
      headers,
      body: form.body,
    });
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : t('replay.failed');
  } finally {
    sending.value = false;
  }
}

function switchMode(mode: 'raw' | 'json'): void {
  form.bodyMode = mode;
  if (mode === 'json') form.body = prettyJson(form.body);
}

const resultBody = computed(() => {
  if (!result.value) return '';
  if (result.value.isBinary) return '';
  return prettyJson(result.value.body);
});

const resultLanguage = computed(() => {
  const ct = result.value?.headers?.['content-type'] ?? '';
  if (ct.includes('json')) return 'json';
  if (ct.includes('html')) return 'html';
  if (ct.includes('xml')) return 'xml';
  if (ct.includes('javascript')) return 'javascript';
  return 'plaintext';
});

const resultHeaders = computed(() =>
  Object.entries(result.value?.headers ?? {}).map(([k, v]) => ({ key: k, value: String(v) })),
);

const statusClass = computed(() => {
  const s = result.value?.status ?? 0;
  if (s >= 500) return 'pill--bad';
  if (s >= 400) return 'pill--warn';
  return 'pill--ok';
});

/** F10.2：复制改为 CopyIcon 图标按钮，这里只提供要复制的文本（响应体原文） */
const resultText = computed(() => result.value?.body ?? '');
</script>

<template>
  <NModal
    :show="visible"
    preset="card"
    :title="t('replay.title')"
    :style="{ width: isMobile ? '100%' : '720px', maxWidth: '96vw' }"
    :bordered="false"
    @update:show="visible = $event"
  >
    <div class="replay">
      <p class="hint">{{ t('replay.hint') }}</p>

      <div class="grid-3">
        <div>
          <div class="label">{{ t('replay.method') }}</div>
          <NSelect v-model:value="form.method" :options="methodOptions" />
        </div>
        <div>
          <div class="label">{{ t('replay.path') }}</div>
          <NInput v-model:value="form.path" placeholder="user/user/getUserStrategy" />
        </div>
        <div>
          <div class="label">{{ t('replay.query') }}</div>
          <NInput v-model:value="form.query" placeholder="a=1&b=2" />
        </div>
      </div>

      <div class="block">
        <div class="label">{{ t('replay.headersEdit') }}</div>
        <CodeEditor v-model="form.headers" language="json" :min-height="120" :max-height="220" />
      </div>

      <div class="block">
        <div class="row block-head">
          <span class="label">{{ t('replay.bodyEdit') }}</span>
          <div class="seg">
            <button :class="{ on: form.bodyMode === 'raw' }" @click="switchMode('raw')">{{ t('replay.raw') }}</button>
            <button :class="{ on: form.bodyMode === 'json' }" @click="switchMode('json')">{{ t('replay.json') }}</button>
          </div>
        </div>
        <CodeEditor v-model="form.body" :language="bodyLanguage" :min-height="140" :max-height="280" />
      </div>

      <div v-if="errorMsg" class="err">{{ errorMsg }}</div>

      <div class="actions">
        <button class="btn btn--primary" :disabled="sending" @click="send">
          {{ sending ? t('replay.sending') : t('replay.send') }}
        </button>
        <span class="hint-inline">{{ t('replay.historyHint') }}</span>
      </div>

      <div v-if="result" class="result">
        <div class="row result-head">
          <span class="label">{{ t('replay.result') }}</span>
          <span class="pill" :class="statusClass">HTTP {{ result.status }}</span>
          <span class="mono muted">{{ formatMs(result.durationMs) }}</span>
          <span class="grow"></span>
          <!-- F10.2：复制按钮图标化 -->
          <CopyIcon :value="resultText" :label="t('common.copy')" />
        </div>

        <div class="hdr-table">
          <div v-for="h in resultHeaders" :key="h.key" class="hdr-row">
            <span class="hdr-k mono">{{ h.key }}</span>
            <span class="hdr-v mono">{{ h.value }}</span>
          </div>
        </div>

        <div v-if="result.isBinary" class="empty">{{ t('detail.binary') }}</div>
        <div v-else-if="!result.body" class="empty">{{ t('detail.empty') }}</div>
        <CodeViewer v-else :value="resultBody" :language="resultLanguage" :max-height="320" />
      </div>
    </div>
  </NModal>
</template>

<style scoped>
.replay {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.hint {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
.grid-3 {
  display: grid;
  grid-template-columns: 130px minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--sp-3);
}
.grid-3 > div > .label {
  display: block;
  margin-bottom: 6px;
}
.block > .label {
  display: block;
  margin-bottom: 6px;
}
.block-head {
  justify-content: space-between;
  margin-bottom: 6px;
}
.block-head .label {
  margin: 0;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.hint-inline {
  font-size: var(--text-xs);
  color: var(--muted);
}
.err {
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--ctl-radius);
  background: #fef3f2;
  border: 1px solid #f7d8d5;
  color: var(--bad);
  font-size: var(--text-sm);
}
.result {
  border-top: 1px solid var(--line-soft);
  padding-top: var(--sp-4);
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.result-head {
  flex-wrap: wrap;
}
.hdr-table {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  overflow: hidden;
}
.hdr-row {
  display: grid;
  grid-template-columns: minmax(120px, 34%) minmax(0, 1fr);
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  font-size: var(--text-xs);
  border-bottom: 1px solid var(--line-soft);
}
.hdr-row:last-child {
  border-bottom: 0;
}
.hdr-k {
  color: var(--muted);
  word-break: break-all;
}
.hdr-v {
  color: var(--ink-2);
  word-break: break-all;
}
@media (max-width: 899px) {
  .grid-3 {
    grid-template-columns: 1fr;
  }
}
</style>
