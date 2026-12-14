<script setup lang="ts">
import { ref } from 'vue';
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

const nodes = ref<ClusterNode[]>([]);
const summary = ref<ClusterSummary | null>(null);
const loading = ref(false);
const newName = ref('');
const createdToken = ref('');

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ clusterNodes: ClusterNode[]; clusterSummary: ClusterSummary }>(
      `query {
        clusterNodes { nodeId name role status configVersion lastSeenAt lastError version versionCode listenAddr }
        clusterSummary { total online offline configVersion }
      }`,
    );
    nodes.value = data.clusterNodes ?? [];
    summary.value = data.clusterSummary ?? null;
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
      <el-button size="small" :loading="loading" @click="load">{{ t('cluster.refresh') }}</el-button>
    </div>

    <div class="cluster-add">
      <el-input v-model="newName" :placeholder="t('cluster.namePlaceholder')" size="small" @keyup.enter="addNode" />
      <el-button size="small" type="primary" @click="addNode">{{ t('cluster.addNode') }}</el-button>
      <el-button size="small" @click="bumpVersion">{{ t('cluster.bumpVersion') }}</el-button>
    </div>

    <el-alert v-if="createdToken" type="warning" :closable="false" class="cluster-token">
      <template #title>{{ t('cluster.tokenTitle') }}</template>
      <div class="token-value">{{ createdToken }}</div>
      <div class="token-note">{{ t('cluster.tokenNote') }}</div>
    </el-alert>

    <el-table :data="nodes" size="small" v-loading="loading" style="width: 100%">
      <el-table-column prop="name" :label="t('cluster.colName')" min-width="110" />
      <el-table-column prop="role" :label="t('cluster.colRole')" width="80" />
      <el-table-column :label="t('cluster.colStatus')" width="80">
        <template #default="{ row }">
          <span :class="row.status === 'online' ? 'ok' : 'off'">{{ statusText(row.status) }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="configVersion" :label="t('cluster.configVersion')" width="90" />
      <el-table-column prop="version" :label="t('cluster.colVersion')" width="90" />
      <el-table-column :label="t('cluster.colLastSeen')" min-width="140">
        <template #default="{ row }">{{ row.lastSeenAt ? formatTime(row.lastSeenAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="" width="70">
        <template #default="{ row }">
          <el-button size="small" type="danger" link @click="removeNode(row)">{{ t('cluster.remove') }}</el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="!nodes.length && !loading" class="cluster-empty">{{ t('cluster.empty') }}</p>
  </div>
</template>

<style scoped>
.cluster-panel { padding: 4px 0; }
.cluster-hint { color: var(--el-text-color-secondary); font-size: 13px; margin: 0 0 12px; line-height: 1.6; }
.cluster-summary { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; font-size: 13px; margin-bottom: 12px; }
.cluster-add { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.cluster-add :deep(.el-input) { max-width: 260px; }
.cluster-token { margin-bottom: 12px; }
.token-value { font-family: monospace; word-break: break-all; font-size: 12px; user-select: all; margin: 6px 0; }
.token-note { font-size: 12px; color: var(--el-text-color-secondary); }
.ok { color: var(--el-color-success); }
.off { color: var(--el-color-danger); }
.cluster-empty { color: var(--el-text-color-placeholder); font-size: 13px; text-align: center; padding: 20px 0; }
</style>
