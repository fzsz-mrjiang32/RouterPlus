<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { gql } from '../api';
import { t } from '../i18n';
import type { BannedIp, DnsAccount, PluginInfo } from '../types';

const plugins = ref<PluginInfo[]>([]);
const accounts = ref<DnsAccount[]>([]);
const loading = ref(false);
const saving = ref(false);
const busy = ref<string | null>(null);

const PLUGIN_FIELDS = `id name version enabled config configSchema note capabilities description`;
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

/** security.ipban 管理 */
const bannedIps = ref<BannedIp[]>([]);
const ipForm = reactive({ ip: '', reason: '', expiresAt: '' });

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ plugins: PluginInfo[]; dnsAccounts: DnsAccount[]; bannedIps: BannedIp[] }>(
      `query { plugins { ${PLUGIN_FIELDS} } dnsAccounts { ${DNS_FIELDS} }
        bannedIps { id ip reason createdAt expiresAt } }`,
    );
    plugins.value = data.plugins;
    accounts.value = data.dnsAccounts;
    bannedIps.value = data.bannedIps ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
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

async function banIp(): Promise<void> {
  const ip = ipForm.ip.trim();
  if (!ip) {
    ElMessage.warning(t('plugins.ipRequired'));
    return;
  }
  try {
    await gql(
      `mutation($ip: String!, $reason: String, $expiresAt: DateTime) {
        banIp(ip: $ip, reason: $reason, expiresAt: $expiresAt) { id }
      }`,
      {
        ip,
        reason: ipForm.reason || null,
        expiresAt: ipForm.expiresAt ? new Date(ipForm.expiresAt).toISOString() : null,
      },
    );
    ElMessage.success(t('common.saved'));
    Object.assign(ipForm, { ip: '', reason: '', expiresAt: '' });
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function unbanIp(ip: string): Promise<void> {
  try {
    await gql(`mutation($ip: String!) { unbanIp(ip: $ip) }`, { ip });
    ElMessage.success(t('common.saved'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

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

onMounted(load);
</script>

<template>
  <div>
    <PageHeader :title="t('plugins.title')" :subtitle="t('plugins.subtitle')" />

    <div class="grid" v-loading="loading">
      <div v-for="p in plugins" :key="p.id" class="card" :class="{ off: !p.enabled }">
        <div class="head">
          <div>
            <div class="name">{{ p.name }}</div>
            <div class="ver mono">v{{ p.version }}</div>
          </div>
          <el-switch :model-value="p.enabled" @change="toggle(p)" />
        </div>
        <p class="desc">{{ p.description }}</p>
        <div class="caps">
          <span v-for="c in p.capabilities" :key="c" class="tag">{{ c }}</span>
        </div>
        <div class="foot">
          <el-button link type="primary" @click="openConfig(p)">{{ t('plugins.config') }}</el-button>
        </div>
      </div>
    </div>

    <!-- IP 封禁管理（security.ipban） -->
    <div class="section-head">
      <h3>{{ t('plugins.ipbanTitle') }}</h3>
    </div>
    <p class="hint">{{ t('plugins.ipbanHint') }}</p>
    <div class="card ipban-card">
      <div class="ip-form">
        <el-input v-model="ipForm.ip" :placeholder="t('plugins.ipPlaceholder')" class="ip-input" />
        <el-input v-model="ipForm.reason" :placeholder="t('plugins.ipReason')" class="ip-reason" />
        <el-input v-model="ipForm.expiresAt" :placeholder="t('plugins.ipExpires')" class="ip-expire" />
        <button class="btn btn--primary btn--sm" :disabled="!ipForm.ip.trim()" @click="banIp">
          {{ t('plugins.banIp') }}
        </button>
      </div>
      <el-table :data="bannedIps" size="small">
        <el-table-column :label="t('plugins.ip')" min-width="150" prop="ip" />
        <el-table-column :label="t('plugins.ipReason')" min-width="180" prop="reason" />
        <el-table-column :label="t('plugins.ipExpires')" min-width="180" prop="expiresAt" />
        <el-table-column :label="t('sessions.actions')" width="90">
          <template #default="{ row }">
            <el-button link type="primary" @click="unbanIp(row.ip)">{{ t('plugins.unbanIp') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <div class="section-head">
      <h3>{{ t('plugins.cfTitle') }}</h3>
      <el-button size="small" @click="openDns()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newDnsAccount') }}</el-button>
    </div>
    <p class="hint">{{ t('plugins.cfHint') }}</p>

    <div class="table-card">
      <el-table :data="accounts" size="small" style="width: 100%">
        <el-table-column :label="t('gateway.name')" min-width="140" prop="name" />
        <el-table-column :label="t('gateway.dnsToken')" min-width="200">
          <template #default="{ row }"><span class="mono small">{{ row.apiTokenMasked }}</span></template>
        </el-table-column>
        <el-table-column :label="t('gateway.dnsZone')" min-width="180">
          <template #default="{ row }"><span class="mono small">{{ row.zoneId || '—' }}</span></template>
        </el-table-column>
        <el-table-column :label="t('gateway.dnsPublicIp')" min-width="140">
          <template #default="{ row }"><span class="mono small">{{ row.publicIp || '—' }}</span></template>
        </el-table-column>
        <el-table-column :label="t('common.actions')" width="130" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openDns(row)">{{ t('common.edit') }}</el-button>
            <el-button link type="danger" @click="removeDns(row)">{{ t('common.delete') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="configOpen" :title="`${t('plugins.config')} · ${configTarget?.name ?? ''}`" width="min(520px, 94vw)">
      <div v-if="configFields.length > 0" class="cfg-form">
        <div v-for="f in configFields" :key="f.key" class="cfg-row">
          <div class="cfg-main">
            <div class="cfg-label">{{ f.label }}</div>
            <div v-if="f.hint" class="cfg-hint">{{ f.hint }}</div>
          </div>
          <div class="cfg-ctl">
            <el-switch
              v-if="f.type === 'boolean'"
              :model-value="Boolean(configValues[f.key])"
              @update:model-value="(v: string | number | boolean) => setField(f.key, Boolean(v))"
            />
            <el-input-number
              v-else-if="f.type === 'number'"
              :model-value="Number(configValues[f.key] ?? 0)"
              :min="f.min"
              :max="f.max"
              controls-position="right"
              @update:model-value="(v: number | undefined) => setField(f.key, Number(v ?? 0))"
            />
            <el-select
              v-else-if="f.type === 'select'"
              :model-value="configValues[f.key]"
              @update:model-value="(v: unknown) => setField(f.key, v)"
            >
              <el-option v-for="o in f.options ?? []" :key="String(o.value)" :label="o.label" :value="o.value" />
            </el-select>
            <el-input
              v-else
              :model-value="String(configValues[f.key] ?? '')"
              @update:model-value="(v: string) => setField(f.key, v)"
            />
          </div>
        </div>
      </div>
      <el-input v-else v-model="configRaw" type="textarea" :rows="8" class="mono" />
      <template #footer>
        <el-button @click="configOpen = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="saveConfig">{{ t('plugins.saveConfig') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="dnsOpen" :title="t('gateway.dnsAccount')" width="min(520px, 94vw)">
      <el-form label-position="top">
        <el-form-item :label="t('gateway.name')"><el-input v-model="dnsForm.name" /></el-form-item>
        <el-form-item :label="t('gateway.dnsToken')">
          <el-input v-model="dnsForm.apiToken" type="password" show-password :placeholder="t('gateway.dnsTokenHint')" />
        </el-form-item>
        <el-form-item :label="t('gateway.dnsZone')">
          <el-input v-model="dnsForm.zoneId" :placeholder="t('gateway.dnsZoneHint')" />
        </el-form-item>
        <el-form-item :label="t('gateway.dnsPublicIp')">
          <div class="row-inline">
            <el-input v-model="dnsForm.publicIp" :placeholder="t('gateway.dnsPublicIpHint')" />
            <el-button @click="detectIp">{{ t('gateway.dnsDetect') }}</el-button>
          </div>
        </el-form-item>
        <el-checkbox v-model="dnsForm.autoDns">{{ t('gateway.dnsAuto') }}</el-checkbox>
      </el-form>
      <template #footer>
        <el-button :loading="busy === 'test'" @click="testDns">{{ t('gateway.dnsTest') }}</el-button>
        <el-button @click="dnsOpen = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="saveDns">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 14px;
  margin-bottom: 26px;
}
.ipban-card {
  padding: 12px 14px;
  margin-bottom: 16px;
}
.ip-form {
  display: flex;
  gap: 8px;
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
  border-radius: 16px;
  padding: 16px;
  box-shadow: var(--shadow-soft);
}
.card.off {
  opacity: 0.62;
}
.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.name {
  font-weight: 700;
  font-size: 14px;
}
.ver {
  font-size: 10.5px;
  color: var(--muted);
  margin-top: 2px;
}
.desc {
  font-size: 12px;
  color: var(--ink-2);
  line-height: 1.5;
  margin: 10px 0;
  min-height: 36px;
}
.caps {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--ink-2);
}
.foot {
  margin-top: 12px;
  border-top: 1px solid var(--line-soft);
  padding-top: 8px;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 6px;
}
.section-head h3 {
  font-size: 14px;
  margin: 0;
}
.hint {
  font-size: 11.5px;
  color: var(--muted);
  margin: 0 0 12px;
}
.table-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 16px;
  overflow: hidden;
  box-shadow: var(--shadow-soft);
}
.row-inline {
  display: flex;
  gap: 8px;
  width: 100%;
}
.mono {
  font-family: var(--mono);
}
.small {
  font-size: 11.5px;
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
  gap: 18px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line-soft);
}
/* 手机：标签与控件上下堆叠，避免横向挤压/滚动 */
@media (max-width: 560px) {
  .cfg-row {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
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
  font-size: 13px;
  font-weight: 600;
}
.cfg-hint {
  margin-top: 3px;
  font-size: 11.5px;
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
