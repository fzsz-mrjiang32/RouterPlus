<script setup lang="ts">
/**
 * RP++ Workers 管理页：对齐 mitmproxy addon 心智模型的自托管脚本运行时。
 * - 列表 / 新建 / 编辑（Monaco 脚本编辑）/ 启停 / 删除 / 可配超时；
 * - 试运行：输入 flow.request，展示返回值、console 日志、耗时、flow 快照；
 * - 顶部资源占用条：CPU / 内存 / 负载 / 运行时间。
 */
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { NInput, NInputNumber, NModal, NSwitch } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { gql } from '../api';
import { t } from '../i18n';
import { formatTime } from '../utils/time';
import type { ResourceUsage, Worker, WorkerRunResult } from '../types';

const CodeEditor = defineAsyncComponent(() => import('../components/CodeEditor.vue'));

const route = useRoute();

/**
 * 全局搜索定位（v1.0.1）：?focus=<workerId> 滚动到对应卡片并短暂高亮。
 * 搜索结果直接跳到列表不够——用户还得自己找哪一条，尤其名字相近时。
 */
const focusId = ref('');
let focusTimer = 0;

async function focusWorker(): Promise<void> {
  const raw = route.query.focus;
  const id = typeof raw === 'string' ? raw : '';
  if (!id) return;
  focusId.value = id;
  await nextTick();
  const el = document.querySelector<HTMLElement>(`[data-worker-id="${CSS.escape(id)}"]`);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  window.clearTimeout(focusTimer);
  focusTimer = window.setTimeout(() => {
    focusId.value = '';
  }, 2600);
}

watch(() => route.query.focus, () => void focusWorker());

const WORKER_FIELDS = 'id name script route hosts enabled execCount lastRunAt timeoutMs note createdAt updatedAt';

const workers = ref<Worker[]>([]);
const loading = ref(false);
const dialogOpen = ref(false);
const editingId = ref<string | null>(null);
const saving = ref(false);

const form = ref({ name: '', script: '', route: '', hosts: '', enabled: true, timeoutMs: 0, note: '' });
const runOpen = ref(false);
const running = ref(false);
const runInput = ref('');
const runResult = ref<WorkerRunResult | null>(null);
const runTargetId = ref<string | null>(null);

const resource = ref<ResourceUsage | null>(null);

const DEFAULT_SCRIPT = `// mitmproxy 风格：注册 request / response 钩子，操作 flow
addEventListener('request', (flow) => {
  console.log('请求', flow.request.method, flow.request.path);
  // flow.request.headers.set('x-rp', '1');
  // 短路回包：flow.response = new Response(JSON.stringify({ ok: true }), {
  //   status: 200, headers: { 'content-type': 'application/json' }
  // });
  // 阻断：flow.kill();
});

// 也可用经典具名钩子：
// function request(flow) { console.log(flow.request.url); }
// function response(flow) { console.log(flow.response.status_code); }
`;

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ workers: Worker[] }>(`query { workers { ${WORKER_FIELDS} } }`);
    workers.value = data.workers ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

async function loadResource(): Promise<void> {
  try {
    const data = await gql<{ resourceUsage: ResourceUsage }>(
      `query { resourceUsage { cpuPercent memUsedMb memTotalMb memPercent loadAvg uptimeSeconds platform nodeVersion } }`,
    );
    resource.value = data.resourceUsage;
  } catch {
    resource.value = null;
  }
}

function openCreate(): void {
  editingId.value = null;
  form.value = { name: '', script: DEFAULT_SCRIPT, route: '', hosts: '', enabled: true, timeoutMs: 0, note: '' };
  dialogOpen.value = true;
}

function openEdit(w: Worker): void {
  editingId.value = w.id;
  form.value = {
    name: w.name,
    script: w.script,
    route: w.route,
    hosts: w.hosts ?? '',
    enabled: w.enabled,
    timeoutMs: w.timeoutMs ?? 0,
    note: w.note ?? '',
  };
  dialogOpen.value = true;
}

async function save(): Promise<void> {
  saving.value = true;
  try {
    await gql(
      `mutation($input: WorkerInput!) { saveWorker(input: $input) { ${WORKER_FIELDS} } }`,
      {
        input: {
          id: editingId.value ?? undefined,
          name: form.value.name,
          script: form.value.script,
          route: form.value.route,
          hosts: form.value.hosts,
          enabled: form.value.enabled,
          timeoutMs: form.value.timeoutMs,
          note: form.value.note,
        },
      },
    );
    dialogOpen.value = false;
    ElMessage.success(t('rp.workers.saved'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function remove(w: Worker): Promise<void> {
  try {
    await ElMessageBox.confirm(t('rp.workers.deleteConfirm'), t('common.confirm'), { type: 'warning' });
  } catch {
    return;
  }
  try {
    await gql(`mutation($id: ID!) { deleteWorker(id: $id) { ${WORKER_FIELDS} } }`, { id: w.id });
    ElMessage.success(t('rp.workers.deleted'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function toggle(w: Worker): Promise<void> {
  try {
    await gql(`mutation($id: ID!, $enabled: Boolean!) { toggleWorker(id: $id, enabled: $enabled) { id } }`, {
      id: w.id,
      enabled: !w.enabled,
    });
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

function openRun(w?: Worker): void {
  runTargetId.value = w?.id ?? null;
  runInput.value = w
    ? JSON.stringify({ method: 'GET', path: w.route || '/', query: {}, headers: {} }, null, 2)
    : JSON.stringify({ method: 'GET', path: '/test', query: {}, headers: {} }, null, 2);
  runResult.value = null;
  runOpen.value = true;
}

async function doRun(): Promise<void> {
  running.value = true;
  try {
    const data = await gql<{ runWorker: WorkerRunResult }>(
      `mutation($id: ID, $script: String, $input: String) {
        runWorker(id: $id, script: $script, input: $input) { ok result logs error durationMs flowJson }
      }`,
      { id: runTargetId.value, script: runTargetId.value ? null : form.value.script, input: runInput.value },
    );
    runResult.value = data.runWorker;
    if (data.runWorker.ok) ElMessage.success(t('rp.workers.testPassed'));
    else ElMessage.error(t('rp.workers.testFailed'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    running.value = false;
  }
}

/** 绑定展示：hosts + route → https://host/path（hosts 为空时显示 *） */
function routeLabel(hosts: string, route: string): string {
  const list = String(hosts ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const p = String(route ?? '').trim();
  if (!list.length) return `*${p || '/*'}`;
  return list.map((h) => `https://${h}${p || '/*'}`).join(', ');
}

function formatFlow(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}

const uptimeText = computed(() => {
  if (!resource.value) return '—';
  const s = resource.value.uptimeSeconds;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`;
});

onMounted(async () => {
  void loadResource();
  await load();
  // 列表到位后再定位，否则 querySelector 找不到节点
  await focusWorker();
});
</script>

<template>
  <div>
    <PageHeader :title="t('rp.workers.title')" :subtitle="t('rp.workers.subtitle')">
      <template #actions>
        <span class="pill pill--warn" :title="t('rp.workers.experimentalHint')">{{ t('common.experimental') }}</span>
        <button class="btn btn--sm" type="button" @click="loadResource">{{ t('rp.refresh') }}</button>
        <button class="btn btn--sm btn--primary" type="button" @click="openCreate">
          <LucideIcon name="plus" :size="14" /> {{ t('rp.workers.newWorker') }}
        </button>
      </template>
    </PageHeader>

    <!-- 资源占用条 -->
    <div class="resource-bar">
      <span class="resource-title"><LucideIcon name="activity" :size="14" /> {{ t('rp.resourceUsage') }}</span>
      <span class="resource-item"><b>{{ t('rp.cpuUsage') }}</b> <span class="mono">{{ resource?.cpuPercent ?? '—' }}%</span></span>
      <span class="resource-item"><b>{{ t('rp.memUsage') }}</b> <span class="mono">{{ resource ? `${resource.memUsedMb} / ${resource.memTotalMb} MB` : '—' }}</span></span>
      <span class="resource-item"><b>{{ t('rp.loadAvg') }}</b> <span class="mono">{{ resource?.loadAvg?.map((n) => n.toFixed(2)).join(' / ') || '—' }}</span></span>
      <span class="resource-item"><b>{{ t('rp.uptime') }}</b> <span class="mono">{{ uptimeText }}</span></span>
      <span class="resource-env mono">{{ resource?.platform }} · {{ resource?.nodeVersion }}</span>
    </div>

    <div v-if="loading" class="empty">{{ t('common.loading') }}</div>
    <div v-else-if="workers.length === 0" class="empty">{{ t('rp.workers.empty') }}</div>
    <div v-else class="worker-list">
      <div
        v-for="w in workers"
        :key="w.id"
        class="worker-card"
        :class="{ off: !w.enabled, 'is-focus': focusId === w.id }"
        :data-worker-id="w.id"
      >
        <div class="worker-main">
          <div class="worker-head">
            <span class="worker-name">{{ w.name }}</span>
            <span class="route mono" v-if="w.route || w.hosts">{{ routeLabel(w.hosts, w.route) }}</span>
            <span class="pill" :class="w.enabled ? 'pill--ok' : 'pill--warn'">{{ w.enabled ? t('rp.workers.onLabel') : t('rp.workers.offLabel') }}</span>
          </div>
          <p v-if="w.note" class="worker-note">{{ w.note }}</p>
          <div class="worker-meta mono">
            <span>{{ t('rp.workers.execCount') }}: {{ w.execCount }}</span>
            <span v-if="w.lastRunAt">{{ t('rp.workers.lastRun') }}: {{ formatTime(w.lastRunAt) }}</span>
          </div>
        </div>
        <div class="worker-actions">
          <button class="btn btn--sm" type="button" @click="openRun(w)">{{ t('rp.workers.run') }}</button>
          <button class="btn btn--sm" type="button" @click="openEdit(w)">{{ t('common.edit') }}</button>
          <button class="btn btn--sm" type="button" @click="toggle(w)">{{ w.enabled ? t('rp.workers.disable') : t('rp.workers.enable') }}</button>
          <button class="btn btn--sm btn--danger" type="button" @click="remove(w)">{{ t('common.delete') }}</button>
        </div>
      </div>
    </div>

    <!-- 编辑弹窗 -->
    <NModal
      :show="dialogOpen"
      preset="card"
      :title="editingId ? t('rp.workers.editWorker') : t('rp.workers.newWorker')"
      :style="{ width: 'min(860px, 96vw)' }"
      :bordered="false"
      @update:show="dialogOpen = $event"
    >
      <div class="form-field">
        <label>{{ t('rp.workers.name') }}</label>
        <NInput v-model:value="form.name" :placeholder="t('rp.workers.name')" />
      </div>
      <div class="form-field">
        <label>{{ t('rp.workers.route') }}</label>
        <NInput v-model:value="form.route" class="mono" :placeholder="t('rp.workers.routeHint')" />
        <span class="hint">{{ t('rp.workers.routeHint') }}</span>
      </div>
      <div class="form-field">
        <label>{{ t('rp.workers.hosts') }}</label>
        <NInput v-model:value="form.hosts" class="mono" placeholder="example.com, *.example.com" />
        <span class="hint">{{ t('rp.workers.hostsHint') }}</span>
      </div>
      <div class="form-field" v-if="form.route || form.hosts">
        <label>{{ t('rp.workers.fullRoute') }}</label>
        <span class="route-preview mono">{{ routeLabel(form.hosts, form.route) }}</span>
      </div>
      <div class="form-field">
        <label>{{ t('rp.workers.script') }}</label>
        <CodeEditor v-model="form.script" language="javascript" :min-height="240" :max-height="440" />
        <span class="hint">{{ t('rp.workers.codeHint') }}</span>
      </div>
      <div class="form-field inline">
        <NSwitch v-model:value="form.enabled" /> <span>{{ t('rp.workers.enabled') }}</span>
      </div>
      <div class="form-field">
        <label>{{ t('rp.workers.timeoutMs') }}</label>
        <NInputNumber v-model:value="form.timeoutMs" :min="0" :max="30000" :step="500" />
        <span class="hint">{{ t('rp.workers.timeoutHint') }}</span>
      </div>
      <template #footer>
        <button class="btn" type="button" @click="dialogOpen = false">{{ t('common.cancel') }}</button>
        <button class="btn btn--sm btn--primary" type="button" :disabled="saving || !form.name.trim()" @click="save">
          {{ saving ? t('common.loading') : t('rp.workers.save') }}
        </button>
      </template>
    </NModal>

    <!-- 试运行弹窗 -->
    <NModal
      :show="runOpen"
      preset="card"
      :title="t('rp.workers.runTitle')"
      :style="{ width: 'min(720px, 96vw)' }"
      :bordered="false"
      @update:show="runOpen = $event"
    >
      <div class="form-field">
        <label>{{ t('rp.workers.runInput') }}</label>
        <CodeEditor v-model="runInput" language="json" :min-height="120" :max-height="240" />
      </div>
      <button class="btn btn--sm btn--primary" type="button" :disabled="running" @click="doRun">
        {{ running ? t('common.loading') : t('rp.workers.run') }}
      </button>
      <template v-if="runResult">
        <div class="form-field">
          <label>{{ t('rp.workers.runResult') }}</label>
          <pre class="result mono">{{ runResult.ok ? runResult.result : runResult.error }}</pre>
        </div>
        <div v-if="runResult.logs.length" class="form-field">
          <label>{{ t('rp.workers.runLogs') }}</label>
          <pre class="result mono">{{ runResult.logs.join('\n') }}</pre>
        </div>
        <div v-if="runResult.flowJson" class="form-field">
          <label>flow（mitmproxy 快照）</label>
          <pre class="result mono">{{ formatFlow(runResult.flowJson) }}</pre>
        </div>
        <div class="run-duration mono">{{ runResult.durationMs }} ms</div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.resource-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-5);
  flex-wrap: wrap;
  padding: var(--sp-4) var(--sp-5);
  margin-bottom: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  background: var(--surface);
  font-size: var(--text-sm);
}
.resource-title {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  font-weight: 650;
  color: var(--accent);
}
.resource-item b {
  color: var(--muted);
  font-weight: 500;
  margin-right: 4px;
}
.resource-env {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--muted);
  white-space: nowrap;
}
.worker-list {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.worker-card {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  padding: var(--sp-4) var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
}
.worker-card.off {
  opacity: 0.6;
}
/* 全局搜索跳转定位：短暂高亮目标卡片，2.6s 后自动褪去 */
.worker-card.is-focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-16);
}
.worker-main {
  flex: 1;
  min-width: 0;
}
.worker-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.worker-name {
  font-weight: 650;
  font-size: var(--text-md);
}
.route {
  font-size: var(--text-xs);
  color: var(--accent);
  background: var(--field);
  padding: 1px var(--sp-2);
  border-radius: 6px;
}
.worker-note {
  margin: 6px 0 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.worker-meta {
  display: flex;
  gap: var(--sp-4);
  margin-top: 6px;
  font-size: var(--text-2xs);
  color: var(--muted);
}
.worker-actions {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  justify-content: flex-end;
}
.form-field {
  margin-bottom: 14px;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.form-field.inline {
  flex-direction: row;
  align-items: center;
}
.form-field label {
  font-size: var(--text-sm);
  font-weight: 600;
}
.hint {
  font-size: var(--text-xs);
  color: var(--muted);
}
.result {
  margin: 0;
  padding: var(--sp-3) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-xs);
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.route-preview {
  display: inline-block;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  font-size: var(--text-xs);
  color: var(--accent);
  word-break: break-all;
}
.run-duration {
  margin-top: 8px;
  font-size: var(--text-xs);
  color: var(--muted);
}
.empty {
  padding: var(--sp-7);
  text-align: center;
  color: var(--muted);
  font-size: var(--text-md);
}
@media (max-width: 720px) {
  .worker-card {
    flex-direction: column;
    align-items: stretch;
  }
  .worker-actions {
    justify-content: flex-start;
  }
  .resource-env {
    margin-left: 0;
  }
}
</style>
