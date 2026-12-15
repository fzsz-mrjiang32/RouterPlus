<script setup lang="ts">
import { computed, h, ref } from 'vue';
import { NAlert, NButton, NDataTable, NInput } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import { gql } from '../api';
import { t } from '../i18n';
import { formatTime } from '../utils/time';

interface ClusterNode {
  nodeId: string;
  name: string;
  role: string;
  status: string;
  configVersion: number;
  lastSeenAt: string | null;
  lastError: string | null;
  version: string | null;
  versionCode: number | null;
  listenAddr: string | null;
}
interface ClusterSummary {
  total: number;
  online: number;
  offline: number;
  configVersion: number;
}
/** v2.0.0-b2 二期：跨节点聚合统计（只累加在线节点） */
interface ClusterTrafficTotals {
  requests: number;
  bytesIn: number;
  bytesOut: number;
  online: number;
  total: number;
}

const nodes = ref<ClusterNode[]>([]);
const summary = ref<ClusterSummary | null>(null);
const traffic = ref<ClusterTrafficTotals | null>(null);
const loading = ref(false);
const newName = ref('');
const createdToken = ref('');

/** 字节数格式化（与 CDN 面板一致的口径） */
function fmtBytes(n: number): string {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{
      clusterNodes: ClusterNode[];
      clusterSummary: ClusterSummary;
      clusterTraffic: { totals: ClusterTrafficTotals };
    }>(
      `query {
        clusterNodes { nodeId name role status configVersion lastSeenAt lastError version versionCode listenAddr stats }
        clusterSummary { total online offline configVersion }
        clusterTraffic { totals { requests bytesIn bytesOut online total } }
      }`,
    );
    nodes.value = data.clusterNodes ?? [];
    summary.value = data.clusterSummary ?? null;
    traffic.value = data.clusterTraffic?.totals ?? null;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cluster.loadFailed'));
  } finally {
    loading.value = false;
  }
}

async function addNode(): Promise<void> {
  const name = newName.value.trim();
  if (!name) {
    ElMessage.warning(t('cluster.nameRequired'));
    return;
  }
  try {
    const data = await gql<{ addClusterNode: { node: ClusterNode; token: string } }>(
      `mutation($name: String!) { addClusterNode(name: $name) { node { nodeId name } token } }`,
      { name },
    );
    createdToken.value = data.addClusterNode.token;
    newName.value = '';
    ElMessage.success(t('cluster.addedHint'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cluster.addFailed'));
  }
}

async function removeNode(node: ClusterNode): Promise<void> {
  try {
    await ElMessageBox.confirm(t('cluster.removeConfirm', { name: node.name }), t('cluster.removeTitle'), {
      type: 'warning',
    });
    await gql(`mutation($id: ID!) { removeClusterNode(nodeId: $id) }`, { id: node.nodeId });
    ElMessage.success(t('cluster.removed'));
    await load();
  } catch {
    /* 用户取消 */
  }
}

async function bumpVersion(): Promise<void> {
  try {
    await gql(`mutation { bumpClusterConfigVersion }`);
    ElMessage.success(t('cluster.bumped'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('cluster.bumpFailed'));
  }
}

function statusText(status: string): string {
  return status === 'online' ? t('cluster.online') : t('cluster.offline');
}

const columns = computed<DataTableColumns<ClusterNode>>(() => [
  { title: t('cluster.colName'), key: 'name', minWidth: 110 },
  { title: t('cluster.colRole'), key: 'role', width: 80 },
  {
    title: t('cluster.colStatus'),
    key: 'status',
    width: 80,
    render: (row) => h('span', { class: row.status === 'online' ? 'ok' : 'off' }, statusText(row.status)),
  },
  { title: t('cluster.configVersion'), key: 'configVersion', width: 90 },
  { title: t('cluster.colVersion'), key: 'version', width: 90 },
  {
    title: t('cluster.colLastSeen'),
    key: 'lastSeenAt',
    minWidth: 140,
    render: (row) => (row.lastSeenAt ? formatTime(row.lastSeenAt) : '—'),
  },
  {
    title: '',
    key: 'actions',
    width: 70,
    render: (row) =>
      h(
        NButton,
        { size: 'small', type: 'error', text: true, onClick: () => removeNode(row) },
        { default: () => t('cluster.remove') },
      ),
  },
]);

defineExpose({ load });
</script>

<template>
  <div class="cluster-panel">
    <p class="cluster-hint">{{ t('cluster.hint') }}</p>

    <div v-if="summary" class="cluster-summary">
      <span>{{ t('cluster.total') }}: <b>{{ summary.total }}</b></span>
      <span>{{ t('cluster.online') }}: <b class="ok">{{ summary.online }}</b></span>
      <span>{{ t('cluster.offline') }}: <b class="off">{{ summary.offline }}</b></span>
      <span>{{ t('cluster.configVersion') }}: <b>{{ summary.configVersion }}</b></span>
      <span v-if="traffic">
        {{ t('cluster.requests24h') }}: <b>{{ traffic.requests }}</b>
      </span>
      <span v-if="traffic">
        {{ t('cluster.traffic24h') }}: <b>{{ fmtBytes(traffic.bytesIn + traffic.bytesOut) }}</b>
      </span>
      <NButton size="small" :loading="loading" @click="load">{{ t('cluster.refresh') }}</NButton>
    </div>

    <div class="cluster-add">
      <NInput
        v-model:value="newName"
        :placeholder="t('cluster.namePlaceholder')"
        size="small"
        class="cluster-add-input"
        @keyup.enter="addNode"
      />
      <NButton size="small" type="primary" @click="addNode">{{ t('cluster.addNode') }}</NButton>
      <NButton size="small" @click="bumpVersion">{{ t('cluster.bumpVersion') }}</NButton>
    </div>

    <NAlert v-if="createdToken" type="warning" :bordered="false" class="cluster-token">
      <div class="token-title">{{ t('cluster.tokenTitle') }}</div>
      <div class="token-value">{{ createdToken }}</div>
      <div class="token-note">{{ t('cluster.tokenNote') }}</div>
    </NAlert>

    <NDataTable
      :columns="columns"
      :data="nodes"
      :loading="loading"
      :row-key="(row: ClusterNode) => row.nodeId"
      :bordered="false"
      size="small"
    />
    <p v-if="!nodes.length && !loading" class="cluster-empty">{{ t('cluster.empty') }}</p>
  </div>
</template>

<style scoped>
.cluster-panel { padding: var(--sp-1) 0; }
.cluster-hint { color: var(--muted); font-size: var(--text-md); margin: 0 0 12px; line-height: 1.6; }
.cluster-summary { display: flex; flex-wrap: wrap; gap: var(--sp-4); align-items: center; font-size: var(--text-md); margin-bottom: 12px; }
.cluster-add { display: flex; gap: var(--sp-2); margin-bottom: 12px; flex-wrap: wrap; }
.cluster-add-input { max-width: 260px; }
.cluster-token { margin-bottom: 12px; }
.token-title { font-weight: 600; }
.token-value { font-family: monospace; word-break: break-all; font-size: var(--text-sm); user-select: all; margin: 6px 0; }
.token-note { font-size: var(--text-sm); color: var(--muted); }
.ok { color: var(--ok); }
.off { color: var(--bad); }
.cluster-empty { color: var(--muted); font-size: var(--text-md); text-align: center; padding: var(--sp-5) 0; }
</style>
