<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue';
import { NButton, NCheckbox, NDataTable, NInput, NInputNumber, NModal, NSelect, NSwitch } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { gql } from '../api';
import { t } from '../i18n';
import type { DnsAccount, PluginInfo, PluginKernelSnapshot } from '../types';

/**
 * v0.11.6：内嵌在「设置」里时由外层页头负责标题，避免出现两个页头。
 */
defineProps<{ embedded?: boolean }>();

const plugins = ref<PluginInfo[]>([]);
const accounts = ref<DnsAccount[]>([]);
const loading = ref(false);
const saving = ref(false);
const busy = ref<string | null>(null);

const PLUGIN_FIELDS = `id name version enabled config configSchema note capabilities description builtin hooks listens`;
const DNS_FIELDS = `id name provider apiTokenMasked zoneId autoDns publicIp note createdAt`;

const configOpen = ref(false);
interface FieldDef {
  key: string;
  label: string;
  type: 'boolean' | 'number' | 'string' | 'select';
  hint?: string;
  min?: number;
  max?: number;
  options?: Array<{ value: string | number; label: string }>;
  default?: unknown;
}
const configTarget = ref<PluginInfo | null>(null);
const configFields = ref<FieldDef[]>([]);
const configValues = reactive<Record<string, unknown>>({});
const configRaw = ref('{}');
function setField(key: string, value: unknown): void {
  configValues[key] = value;
}

/** 解析插件配置：schema 决定表单，未知键原样保留，避免保存时丢配置 */
function openConfig(p: PluginInfo): void {
  configTarget.value = p;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(p.config || '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  configRaw.value = JSON.stringify(parsed, null, 2);
  let fields: FieldDef[] = [];
  try {
    fields = JSON.parse(p.configSchema || '[]') as FieldDef[];
  } catch {
    fields = [];
  }
  configFields.value = fields;
  for (const k of Object.keys(configValues)) delete configValues[k];
  for (const [k, v] of Object.entries(parsed)) configValues[k] = v;
  for (const f of fields) {
    if (configValues[f.key] === undefined) configValues[f.key] = f.default ?? (f.type === 'boolean' ? false : '');
  }
  configOpen.value = true;
}

const dnsOpen = ref(false);
const dnsForm = reactive({ id: '', name: 'Cloudflare', apiToken: '', zoneId: '', autoDns: true, publicIp: '' });

/** 内核快照：切点挂载 / 事件订阅 / 打点 / 最近事件 */
const kernel = ref<PluginKernelSnapshot | null>(null);
const kernelError = ref(false);

async function loadKernel(): Promise<void> {
  try {
    const data = await gql<{ pluginKernel: string }>(`query { pluginKernel }`);
    kernel.value = JSON.parse(data.pluginKernel) as PluginKernelSnapshot;
    kernelError.value = false;
  } catch {
    kernel.value = null;
    kernelError.value = true;
  }
}

/** 打点按「触发次数」倒序，最吵的排前面 */
const kernelMetrics = computed(() =>
  Object.entries(kernel.value?.metrics ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12),
);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ plugins: PluginInfo[]; dnsAccounts: DnsAccount[] }>(
      `query { plugins { ${PLUGIN_FIELDS} } dnsAccounts { ${DNS_FIELDS} } }`,
    );
    plugins.value = data.plugins;
    accounts.value = data.dnsAccounts;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
  await loadKernel();
}

async function toggle(p: PluginInfo): Promise<void> {
  const action = p.enabled ? t('plugins.off') : t('plugins.on');
  try {
    await ElMessageBox.confirm(t('plugins.toggleConfirm').replace('{action}', action).replace('{name}', p.name), t('common.confirm'));
  } catch {
    return;
  }
  try {
    const r = await gql<{ togglePlugin: PluginInfo[] }>(
      `mutation($id: ID!, $enabled: Boolean!) { togglePlugin(id: $id, enabled: $enabled) { ${PLUGIN_FIELDS} } }`,
      { id: p.id, enabled: !p.enabled },
    );
    plugins.value = r.togglePlugin;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function saveConfig(): Promise<void> {
  if (!configTarget.value) return;
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {};
    if (configFields.value.length === 0) {
      // 没有声明字段的插件才退回 JSON；正常情况下都走表单
      Object.assign(payload, JSON.parse(configRaw.value || '{}'));
    } else {
      for (const [k, v] of Object.entries(configValues)) payload[k] = v;
    }
    const r = await gql<{ savePluginConfig: PluginInfo[] }>(
      `mutation($id: ID!, $config: String!) { savePluginConfig(id: $id, config: $config) { ${PLUGIN_FIELDS} } }`,
      { id: configTarget.value.id, config: JSON.stringify(payload) },
    );
    plugins.value = r.savePluginConfig;
    configOpen.value = false;
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

/* ---------- DNS 账号表格列定义 ---------- */
const accountColumns = computed<DataTableColumns<DnsAccount>>(() => [
  { title: t('gateway.name'), key: 'name', minWidth: 140 },
  {
    title: t('gateway.dnsToken'),
    key: 'apiTokenMasked',
    minWidth: 200,
    render: (row) => h('span', { class: 'mono small' }, row.apiTokenMasked),
  },
  {
    title: t('gateway.dnsZone'),
    key: 'zoneId',
    minWidth: 180,
    render: (row) => h('span', { class: 'mono small' }, row.zoneId || '—'),
  },
  {
    title: t('gateway.dnsPublicIp'),
    key: 'publicIp',
    minWidth: 140,
    render: (row) => h('span', { class: 'mono small' }, row.publicIp || '—'),
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 130,
    fixed: 'right',
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(
          NButton,
          { text: true, type: 'primary', onClick: () => openDns(row) },
          { default: () => t('common.edit') },
        ),
        h(
          NButton,
          { text: true, type: 'error', onClick: () => removeDns(row) },
          { default: () => t('common.delete') },
        ),
      ]),
  },
]);

function openDns(a?: DnsAccount): void {
  Object.assign(dnsForm, {
    id: a?.id ?? '',
    name: a?.name ?? 'Cloudflare',
    apiToken: '',
    zoneId: a?.zoneId ?? '',
    autoDns: a?.autoDns ?? true,
    publicIp: a?.publicIp ?? '',
  });
  dnsOpen.value = true;
}

async function testDns(): Promise<void> {
  if (!dnsForm.apiToken.trim()) return;
  busy.value = 'test';
  try {
    const r = await gql<{ testDnsToken: string[] }>(`mutation($t: String!) { testDnsToken(apiToken: $t) }`, {
      t: dnsForm.apiToken,
    });
    ElMessage.success(t('gateway.dnsTestOk').replace('{n}', String(r.testDnsToken.length)));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = null;
  }
}

async function detectIp(): Promise<void> {
  try {
    const r = await gql<{ detectPublicIp: string }>(`mutation { detectPublicIp }`);
    if (r.detectPublicIp) dnsForm.publicIp = r.detectPublicIp;
  } catch {
    /* 忽略 */
  }
}

async function saveDns(): Promise<void> {
  saving.value = true;
  try {
    await gql(
      `mutation($id: String, $name: String, $token: String, $zone: String, $auto: Boolean, $ip: String) {
        saveDnsAccount(id: $id, name: $name, apiToken: $token, zoneId: $zone, autoDns: $auto, publicIp: $ip) { id }
      }`,
      {
        id: dnsForm.id || null,
        name: dnsForm.name,
        token: dnsForm.apiToken || null,
        zone: dnsForm.zoneId,
        auto: dnsForm.autoDns,
        ip: dnsForm.publicIp,
      },
    );
    dnsOpen.value = false;
    ElMessage.success(t('common.saved'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function removeDns(a: DnsAccount): Promise<void> {
  await gql(`mutation($id: ID!) { deleteDnsAccount(id: $id) }`, { id: a.id });
  await load();
}

/** 内核事件时间戳 → HH:mm:ss */
function formatClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

onMounted(load);
</script>

<template>
  <div>
    <PageHeader v-if="!embedded" :title="t('plugins.title')" :subtitle="t('plugins.subtitle')" />

    <div class="grid" v-loading="loading">
      <div v-for="p in plugins" :key="p.id" class="card" :class="{ off: !p.enabled }">
        <div class="head">
          <div>
            <div class="name">
              {{ p.name }}
              <span class="badge" :class="p.builtin ? 'badge--in' : 'badge--ext'">
                {{ p.builtin ? t('plugins.builtin') : t('plugins.external') }}
              </span>
            </div>
            <div class="ver mono">{{ p.id }} · v{{ p.version }}</div>
          </div>
          <NSwitch :value="p.enabled" @update:value="toggle(p)" />
        </div>
        <p class="desc">{{ p.description }}</p>
        <div class="caps">
          <span v-for="c in p.capabilities" :key="c" class="tag">{{ c }}</span>
          <span v-for="h in p.hooks" :key="`h-${h}`" class="tag tag--hook mono" :title="t('plugins.hookTip')">{{ h }}</span>
          <span v-for="e in p.listens" :key="`e-${e}`" class="tag tag--event mono" :title="t('plugins.eventTip')">{{ e }}</span>
        </div>
        <div class="foot">
          <NButton text type="primary" @click="openConfig(p)">{{ t('plugins.config') }}</NButton>
        </div>
      </div>
    </div>

    <!-- v0.11.6：内核可观测面板——插件到底跑没跑，看打点就知道 -->
    <div class="section-head">
      <h3>{{ t('plugins.kernelTitle') }}</h3>
      <NButton size="small" @click="loadKernel">
        <span class="btn-ico"><LucideIcon name="refresh-cw" :size="14" /></span>{{ t('common.refresh') }}
      </NButton>
    </div>
    <p class="hint">{{ t('plugins.kernelHint') }}</p>

    <div v-if="kernelError" class="kernel card">
      <p class="hint">{{ t('plugins.kernelUnavailable') }}</p>
    </div>
    <div v-else-if="kernel" class="kernel card">
      <div class="kernel-row">
        <span class="tag">{{ t('plugins.builtin') }} {{ kernel.builtin }}</span>
        <span class="tag" :class="kernel.ready ? 'tag--ok' : ''">{{ kernel.ready ? t('plugins.kernelReady') : t('plugins.kernelNotReady') }}</span>
      </div>
      <!-- 第4条：功能由模块提供——展示模块声明的能力（删除模块即能力消失） -->
      <div v-if="kernel.capabilities?.length" class="kernel-row kernel-caps">
        <span class="tag tag--hook mono" v-for="cap in kernel.capabilities" :key="cap">{{ cap }}</span>
      </div>

      <div class="kernel-grid">
        <div class="kernel-col">
          <div class="kernel-title">{{ t('plugins.kernelHooks') }}</div>
          <div v-for="h in kernel.hooks" :key="h.point" class="kernel-line">
            <span class="mono">{{ h.point }}</span>
            <span class="muted">{{ h.plugins.length ? h.plugins.join(', ') : '—' }}</span>
          </div>
        </div>
        <div class="kernel-col">
          <div class="kernel-title">{{ t('plugins.kernelMetrics') }}</div>
          <div v-if="kernelMetrics.length === 0" class="kernel-line muted">{{ t('plugins.kernelNoMetrics') }}</div>
          <div v-for="[k, v] in kernelMetrics" :key="k" class="kernel-line">
            <span class="mono">{{ k }}</span>
            <span class="mono">{{ v }}</span>
          </div>
        </div>
        <div class="kernel-col">
          <div class="kernel-title">{{ t('plugins.kernelEvents') }}</div>
          <div v-if="kernel.recent.length === 0" class="kernel-line muted">{{ t('plugins.kernelNoEvents') }}</div>
          <div v-for="(ev, i) in kernel.recent.slice(0, 8)" :key="`${ev.name}-${ev.at}-${i}`" class="kernel-line">
            <span class="mono">{{ ev.name }}</span>
            <span class="muted">{{ formatClock(ev.at) }}</span>
          </div>
        </div>
      </div>
    </div>

    <div class="section-head">
      <h3>{{ t('plugins.cfTitle') }}</h3>
      <NButton size="small" @click="openDns()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newDnsAccount') }}</NButton>
    </div>
    <p class="hint">{{ t('plugins.cfHint') }}</p>

    <div class="table-card">
      <NDataTable
        :columns="accountColumns"
        :data="accounts"
        :row-key="(row: DnsAccount) => row.id"
        :bordered="false"
        size="small"
        :scroll-x="790"
      />
    </div>

    <NModal
      :show="configOpen"
      preset="card"
      :title="`${t('plugins.config')} · ${configTarget?.name ?? ''}`"
      :style="{ width: 'min(520px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="configOpen = $event"
    >
      <div v-if="configFields.length > 0" class="cfg-form">
        <div v-for="f in configFields" :key="f.key" class="cfg-row">
          <div class="cfg-main">
            <div class="cfg-label">{{ f.label }}</div>
            <div v-if="f.hint" class="cfg-hint">{{ f.hint }}</div>
          </div>
          <div class="cfg-ctl">
            <NSwitch
              v-if="f.type === 'boolean'"
              :value="Boolean(configValues[f.key])"
              @update:value="(v: boolean) => setField(f.key, v)"
            />
            <NInputNumber
              v-else-if="f.type === 'number'"
              :value="Number(configValues[f.key] ?? 0)"
              :min="f.min"
              :max="f.max"
              @update:value="(v: number | null) => setField(f.key, Number(v ?? 0))"
            />
            <NSelect
              v-else-if="f.type === 'select'"
              :value="(configValues[f.key] ?? null) as never"
              :options="(f.options ?? []) as never"
              @update:value="(v: unknown) => setField(f.key, v)"
            />
            <NInput
              v-else
              :value="String(configValues[f.key] ?? '')"
              @update:value="(v: string) => setField(f.key, v)"
            />
          </div>
        </div>
      </div>
      <NInput v-else v-model:value="configRaw" type="textarea" :rows="8" class="mono" />
      <template #footer>
        <NButton @click="configOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="saveConfig">{{ t('plugins.saveConfig') }}</NButton>
      </template>
    </NModal>

    <NModal
      :show="dnsOpen"
      preset="card"
      :title="t('gateway.dnsAccount')"
      :style="{ width: 'min(520px, 94vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="dnsOpen = $event"
    >
      <div class="dns-form">
        <div class="field">
          <div class="label">{{ t('gateway.name') }}</div>
          <NInput v-model:value="dnsForm.name" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsToken') }}</div>
          <NInput
            v-model:value="dnsForm.apiToken"
            type="password"
            show-password-on="click"
            :placeholder="t('gateway.dnsTokenHint')"
          />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsZone') }}</div>
          <NInput v-model:value="dnsForm.zoneId" :placeholder="t('gateway.dnsZoneHint')" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsPublicIp') }}</div>
          <div class="row-inline">
            <NInput v-model:value="dnsForm.publicIp" :placeholder="t('gateway.dnsPublicIpHint')" />
            <NButton @click="detectIp">{{ t('gateway.dnsDetect') }}</NButton>
          </div>
        </div>
        <NCheckbox v-model:checked="dnsForm.autoDns">{{ t('gateway.dnsAuto') }}</NCheckbox>
      </div>
      <template #footer>
        <NButton :loading="busy === 'test'" @click="testDns">{{ t('gateway.dnsTest') }}</NButton>
        <NButton @click="dnsOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="saveDns">{{ t('common.save') }}</NButton>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--sp-4);
  margin-bottom: 26px;
}
.ipban-card {
  padding: var(--sp-3) var(--sp-4);
  margin-bottom: 16px;
}
.ip-form {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.ip-input {
  width: 180px;
}
.ip-reason {
  width: 200px;
}
.ip-expire {
  width: 210px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  padding: var(--sp-4) var(--sp-4) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.card.off {
  opacity: 0.62;
}
.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--sp-3);
}
.name {
  font-weight: 700;
  font-size: var(--text-md);
}
.ver {
  font-size: var(--text-2xs);
  color: var(--muted);
  margin-top: 2px;
}
.desc {
  font-size: var(--text-sm);
  color: var(--ink-2);
  line-height: 1.5;
  margin: 10px 0;
  min-height: 36px;
}
.caps {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.badge {
  margin-left: 6px;
  padding: 1px var(--sp-2);
  border-radius: 6px;
  font-size: var(--text-2xs);
  font-weight: 600;
  vertical-align: middle;
}
.badge--in {
  background: var(--accent-8);
  color: var(--accent);
}
.badge--ext {
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--muted);
}
.tag--hook {
  border-style: dashed;
  color: var(--accent);
}
.tag--event {
  color: var(--muted);
}
.tag--ok {
  color: var(--ok);
}
.kernel {
  padding: var(--sp-4) var(--sp-4);
  margin-bottom: 26px;
}
.kernel-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-bottom: 12px;
}
.kernel-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--sp-4);
}
.kernel-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--ink);
  margin-bottom: 6px;
}
.kernel-line {
  display: flex;
  justify-content: space-between;
  gap: var(--sp-3);
  font-size: var(--text-xs);
  line-height: 1.7;
  border-bottom: 1px dashed var(--line-soft);
}
.kernel-line .muted {
  color: var(--muted);
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag {
  display: inline-block;
  padding: 1px var(--sp-2);
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--ink-2);
}
.foot {
  margin-top: 12px;
  border-top: 1px solid var(--line-soft);
  padding-top: var(--sp-2);
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  margin-bottom: 6px;
}
.section-head h3 {
  font-size: var(--text-md);
  margin: 0;
}
.hint {
  font-size: var(--text-xs);
  color: var(--muted);
  margin: 0 0 12px;
}
.table-card {
  padding: var(--sp-2) var(--sp-4) var(--sp-3);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  overflow: hidden;
  box-shadow: var(--shadow-soft);
}
.row-inline {
  display: flex;
  gap: var(--sp-2);
  width: 100%;
}
.dns-form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.dns-form .label {
  font-size: var(--text-sm);
  color: var(--ink-2);
  margin-bottom: 6px;
}
.row-actions {
  display: flex;
  gap: var(--sp-2);
}
.mono {
  font-family: var(--mono);
}
.small {
  font-size: var(--text-xs);
}
.cfg-form {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cfg-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-5);
  padding: var(--sp-3) 0;
  border-bottom: 1px solid var(--line-soft);
}
/* 手机：标签与控件上下堆叠，避免横向挤压/滚动 */
@media (max-width: 560px) {
  .cfg-row {
    flex-direction: column;
    align-items: stretch;
    gap: var(--sp-2);
  }
  .cfg-ctl {
    width: 100%;
  }
}
.cfg-row:last-child {
  border-bottom: 0;
}
.cfg-main {
  min-width: 0;
}
.cfg-label {
  font-size: var(--text-md);
  font-weight: 600;
}
.cfg-hint {
  margin-top: 3px;
  font-size: var(--text-xs);
  color: var(--muted);
  line-height: 1.5;
}
.cfg-ctl {
  flex: none;
  width: 190px;
  display: flex;
  justify-content: flex-end;
}
</style>
