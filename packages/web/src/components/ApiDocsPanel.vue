<script setup lang="ts">
/**
 * 交互式 API 文档（v2.0.0-a14）。
 *
 * 挂在「设置 → API 密钥」页下：拿到密钥后可直接在这里试调 /api/v1 接口，
 * 不用切到 curl / Postman，也不用自己拼控制台前缀与鉴权头。
 *
 * - 端点清单来自 utils/api-v1-endpoints.ts（与后端控制器对齐）；
 * - 鉴权：Bearer token（npk_…）走 Authorization 头，与 ApiKeyGuard 一致；
 * - 请求走 withBase 拼控制台前缀，避免丢 /_console；
 * - 不落库、不记录 token，纯浏览器端临时试调。
 */
import { computed, reactive, ref } from 'vue';
import { NInput } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
import { withBase } from '../base';
import { t } from '../i18n';
import {
  API_V1_BASE,
  API_V1_ENDPOINTS,
  API_V1_GROUPS,
  type ApiV1Endpoint,
} from '../utils/api-v1-endpoints';

const token = ref('');
const selected = ref<ApiV1Endpoint>(API_V1_ENDPOINTS[0]);
const pathValues = reactive<Record<string, string>>({});
const queryValues = reactive<Record<string, string>>({});
const bodyText = ref('');
const sending = ref(false);
const response = ref<{ status: number; ok: boolean; text: string } | null>(null);

const groupLabel = (id: string): string => {
  const key = `apiDocs.group.${id}`;
  const text = t(key);
  return text !== key ? text : (API_V1_GROUPS.find((g) => g.id === id)?.label ?? id);
};

/** 选中端点时，把示例值灌进参数输入框 */
function selectEndpoint(ep: ApiV1Endpoint): void {
  selected.value = ep;
  for (const k of Object.keys(pathValues)) delete pathValues[k];
  for (const k of Object.keys(queryValues)) delete queryValues[k];
  for (const [k, v] of Object.entries(ep.params ?? {})) pathValues[k] = v;
  for (const [k, v] of Object.entries(ep.query ?? {})) queryValues[k] = v;
  bodyText.value = ep.body ?? '';
  response.value = null;
}
selectEndpoint(API_V1_ENDPOINTS[0]);

/** 把 :param 占位替换为输入值 */
const resolvedPath = computed(() => {
  let p = selected.value.path;
  for (const [k, v] of Object.entries(pathValues)) p = p.replace(`:${k}`, encodeURIComponent(v || `:${k}`));
  return p;
});

const requestUrl = computed(() => {
  const qs = Object.entries(queryValues)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${withBase(API_V1_BASE + resolvedPath.value)}${qs ? `?${qs}` : ''}`;
});

async function send(): Promise<void> {
  if (!token.value.trim()) {
    ElMessage.warning(t('apiDocs.tokenRequired'));
    return;
  }
  sending.value = true;
  response.value = null;
  try {
    const method = selected.value.method;
    const headers: Record<string, string> = { Authorization: `Bearer ${token.value.trim()}` };
    if (bodyText.value.trim()) headers['content-type'] = 'application/json';
    const res = await fetch(requestUrl.value, {
      method,
      headers,
      credentials: 'include',
      body: method === 'GET' || method === 'DELETE' ? undefined : (bodyText.value.trim() || undefined),
    });
    const text = await res.text();
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* 非 JSON（如 raw 下载）原样展示 */
    }
    if (pretty.length > 8000) pretty = pretty.slice(0, 8000) + '\n…（已截断）';
    response.value = { status: res.status, ok: res.ok, text: pretty };
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    sending.value = false;
  }
}

const methodClass = (m: string) => `method-${m.toLowerCase()}`;
</script>

<template>
  <div class="api-docs">
    <div class="api-docs-head">
      <div>
        <div class="doc-title">{{ t('apiDocs.title') }}</div>
        <div class="muted small">{{ t('apiDocs.subtitle') }}</div>
      </div>
      <div class="token-field">
        <span class="label">{{ t('apiDocs.token') }}</span>
        <NInput v-model:value="token" type="password" show-password-on="click" :placeholder="t('apiDocs.tokenPh')" clearable />
      </div>
    </div>

    <div class="api-docs-body">
      <!-- 端点列表 -->
      <div class="endpoint-list">
        <div v-for="g in API_V1_GROUPS" :key="g.id" class="endpoint-group">
          <div class="group-title">{{ groupLabel(g.id) }}</div>
          <button
            v-for="ep in API_V1_ENDPOINTS.filter((e) => e.group === g.id)"
            :key="ep.method + ep.path"
            class="endpoint"
            :class="{ on: selected === ep }"
            type="button"
            @click="selectEndpoint(ep)"
          >
            <span class="method" :class="methodClass(ep.method)">{{ ep.method }}</span>
            <span class="path mono">{{ ep.path }}</span>
          </button>
        </div>
      </div>

      <!-- 调试面板 -->
      <div class="try-panel">
        <div class="try-title">
          <span class="method" :class="methodClass(selected.method)">{{ selected.method }}</span>
          <span class="mono">{{ API_V1_BASE }}{{ selected.path }}</span>
        </div>
        <p class="muted small">{{ selected.desc }}</p>
        <div v-if="selected.scope" class="scope-hint">
          {{ t('apiDocs.requiredScope') }}: <code>{{ selected.scope }}</code>
        </div>

        <div v-if="selected.params" class="try-fields">
          <div v-for="(_, key) in selected.params" :key="key" class="field">
            <div class="label">{{ key }}</div>
            <NInput v-model:value="pathValues[key]" size="small" />
          </div>
        </div>
        <div v-if="selected.query" class="try-fields">
          <div v-for="(_, key) in selected.query" :key="key" class="field">
            <div class="label">{{ key }} (query)</div>
            <NInput v-model:value="queryValues[key]" size="small" clearable />
          </div>
        </div>
        <div v-if="selected.method === 'POST' || selected.method === 'PUT'" class="field">
          <div class="label">JSON body</div>
          <NInput v-model:value="bodyText" type="textarea" :rows="4" class="mono" />
        </div>

        <div class="request-line mono" :title="requestUrl">{{ requestUrl }}</div>
        <button class="btn btn--primary" :disabled="sending" @click="send">
          {{ sending ? t('common.loading') : t('apiDocs.send') }}
        </button>

        <div v-if="response" class="response">
          <div class="response-head">
            <span class="pill" :class="response.ok ? 'pill--ok' : 'pill--bad'">{{ response.status }}</span>
            <span class="muted small">{{ response.ok ? t('apiDocs.success') : t('apiDocs.failed') }}</span>
          </div>
          <pre class="response-body mono">{{ response.text }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.api-docs { display: flex; flex-direction: column; gap: var(--sp-4); }
.api-docs-head { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sp-5); flex-wrap: wrap; }
.doc-title { font-size: var(--text-lg); font-weight: 700; }
.token-field { width: min(320px, 100%); }
.token-field .label { display: block; margin-bottom: 4px; font-size: var(--text-sm); color: var(--muted); }
.api-docs-body { display: grid; grid-template-columns: minmax(220px, 300px) 1fr; gap: var(--sp-4); align-items: start; }
.endpoint-list { max-height: 560px; overflow-y: auto; border: 1px solid var(--line); border-radius: var(--radius-panel); padding: var(--sp-2); background: var(--surface); }
.group-title { font-size: var(--text-xs); font-weight: 700; color: var(--muted); padding: var(--sp-2) var(--sp-2) var(--sp-1); text-transform: uppercase; letter-spacing: 0.05em; }
.endpoint { display: flex; align-items: center; gap: var(--sp-2); width: 100%; padding: var(--sp-2); border: 0; border-radius: var(--ctl-radius-sm); background: transparent; cursor: pointer; text-align: left; color: var(--ink-2); }
.endpoint:hover { background: var(--hover-bg); }
.endpoint.on { background: var(--accent-8); }
.endpoint .path { font-size: var(--text-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.method { flex: none; font-size: var(--text-2xs); font-weight: 800; padding: 2px var(--sp-1); border-radius: 5px; letter-spacing: 0.03em; }
/* v2.0.0-b2：method 颜色改走设计令牌，深色主题自动适配（原字面量在深色下对比度不足） */
.method-get { color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.method-post { color: var(--accent); background: var(--accent-8); }
.method-put { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.method-delete { color: var(--bad); background: color-mix(in srgb, var(--bad) 12%, transparent); }
.try-panel { display: flex; flex-direction: column; gap: var(--sp-3); border: 1px solid var(--line); border-radius: var(--radius-panel); padding: var(--sp-4); background: var(--surface); min-width: 0; }
.try-title { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--text-md); font-weight: 600; }
.try-title .mono { overflow-wrap: anywhere; }
.scope-hint { font-size: var(--text-sm); color: var(--muted); }
.scope-hint code { color: var(--accent); }
.try-fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: var(--sp-3); }
.field .label { display: block; margin-bottom: 4px; font-size: var(--text-sm); color: var(--ink-2); }
.request-line { padding: var(--sp-2) var(--sp-3); border-radius: var(--ctl-radius-sm); background: var(--field); font-size: var(--text-xs); overflow-wrap: anywhere; color: var(--muted); }
.response { margin-top: 4px; }
.response-head { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: 6px; }
.response-body { max-height: 320px; overflow: auto; margin: 0; padding: var(--sp-3); border-radius: var(--ctl-radius-sm); background: #0f172a; color: #d7e0f0; font-size: var(--text-xs); line-height: 1.5; }
@media (max-width: 899px) {
  .api-docs-body { grid-template-columns: 1fr; }
  .endpoint-list { max-height: 220px; }
}
</style>
