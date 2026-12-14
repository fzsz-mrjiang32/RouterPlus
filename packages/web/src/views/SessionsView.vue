<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElDropdown, ElDropdownItem, ElDropdownMenu } from 'element-plus';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import { useRouter } from 'vue-router';
import PageHeader from '../components/PageHeader.vue';
import SectionTabs from '../components/SectionTabs.vue';
import IpIdentitiesView from './IpIdentitiesView.vue';
import SessionActions from '../components/SessionActions.vue';
import SessionCredentialDialog from '../components/SessionCredentialDialog.vue';
import CopyIcon from '../components/CopyIcon.vue';
import { banSessionDevices, downloadText, exportSessionsResponses, gql } from '../api';
import { t } from '../i18n';
import { useIsMobile } from '../composables/useMedia';
import { useQueryTab } from '../composables/useQueryTab';
import { formatRelative, formatTime } from '../utils/time';
import { truncateIdentity } from '../utils/identity-display';
import type { BatchResult, ExportResult, KickResult, SessionRow, UserGroup } from '../types';

const rows = ref<SessionRow[]>([]);
const total = ref(0);
const loading = ref(false);
const busyId = ref<string | null>(null);
const router = useRouter();

/** 会话识别信息弹窗（Q3：不含明文 token） */
const credentialOpen = ref(false);
const credentialRow = ref<SessionRow | null>(null);

const isMobile = useIsMobile();

const QUERY = `query Sessions($limit: Int) {
  sessions(limit: $limit) {
    total
    items { id accountKey userName deviceKey source token lastSeenAt active banned banReason userGroupId }
  }
  userGroups { id name }
}`;

const selected = ref<SessionRow[]>([]);
const userGroups = ref<UserGroup[]>([]);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ sessions: { total: number; items: SessionRow[] }; userGroups: UserGroup[] }>(QUERY, {
      limit: 100,
    });
    rows.value = data.sessions.items;
    total.value = data.sessions.total;
    userGroups.value = data.userGroups ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

function account(row: SessionRow): string {
  return row.userName || row.accountKey || t('common.none');
}

/** F12.2：UID（accountKey）为主键——安全清洗 + 截断；userName 为副行展示 */
function uidText(row: SessionRow): string {
  return truncateIdentity(row.accountKey) || truncateIdentity(row.userName) || t('common.none');
}

function statusText(row: SessionRow): string {
  if (row.banned) return t('sessions.banned');
  if (row.active) return t('sessions.online');
  return t('sessions.offline');
}

function statusClass(row: SessionRow): string {
  if (row.banned) return 'pill--bad';
  if (row.active) return 'pill--ok';
  return '';
}

async function ban(row: SessionRow): Promise<void> {
  if (!row.deviceKey) return;
  let reason = '';
  try {
    const res = await ElMessageBox.prompt(t('sessions.confirmBan'), t('sessions.banReason'), {
      confirmButtonText: t('sessions.ban'),
      cancelButtonText: t('common.cancel'),
      inputPlaceholder: t('sessions.banReason'),
      inputValue: '',
    });
    reason = res.value ?? '';
  } catch {
    return;
  }
  busyId.value = row.id;
  try {
    await gql(`mutation($deviceKey: String!, $reason: String) { banDevice(deviceKey: $deviceKey, reason: $reason) }`, {
      deviceKey: row.deviceKey,
      reason: reason || null,
    });
    ElMessage.success(t('sessions.bannedOk'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

async function unban(row: SessionRow): Promise<void> {
  if (!row.deviceKey) return;
  try {
    await ElMessageBox.confirm(`${t('sessions.unban')} ${row.deviceKey}?`, t('sessions.unban'), { type: 'warning' });
  } catch {
    return;
  }
  busyId.value = row.id;
  try {
    await gql(`mutation($deviceKey: String!) { unbanDevice(deviceKey: $deviceKey) }`, { deviceKey: row.deviceKey });
    ElMessage.success(t('sessions.unbannedOk'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

async function revoke(row: SessionRow): Promise<void> {
  try {
    await ElMessageBox.confirm(`${t('sessions.revoke')} ${account(row)}?`, t('sessions.revoke'), { type: 'warning' });
  } catch {
    return;
  }
  busyId.value = row.id;
  try {
    await gql(`mutation($id: ID!) { revokeSession(id: $id) }`, { id: row.id });
    ElMessage.success(t('sessions.revokedOk'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyId.value = null;
  }
}

/**
 * v0.10.3：会话操作统一入口。
 *
 * 历史问题：桌面 5 个 el-button 平铺 + 手机 5 个 btn 平铺，两套逻辑各写一遍；
 * 「注销（从列表删除）」被埋在最不起眼的位置，用户找不到。
 *
 * 现在两种视口共用一个命令分发：`command` → 具体函数。
 * 下拉菜单里按「危险操作在下、日常操作在上」排序，注销单独成项并加图标。
 */
type SessionCommand = 'detail' | 'credentials' | 'traffic' | 'ban' | 'unban' | 'revoke';

async function onCommand(command: string, row: SessionRow): Promise<void> {
  switch (command as SessionCommand) {
    case 'detail':
      openDetail(row);
      break;
    case 'credentials':
      openCredentials(row);
      break;
    case 'traffic':
      viewTraffic(row);
      break;
    case 'ban':
      await ban(row);
      break;
    case 'unban':
      await unban(row);
      break;
    case 'revoke':
      await revoke(row);
      break;
    default:
      break;
  }
}

/** 详情抽屉（v0.10.3：会话详情从「只有凭据弹窗」独立出来） */
const detailOpen = ref(false);
const detailRow = ref<SessionRow | null>(null);

function openDetail(row: SessionRow): void {
  detailRow.value = row;
  detailOpen.value = true;
}

/* ---------------------------- 批量与踢人 ---------------------------- */
const selectedIds = computed(() => selected.value.map((r) => r.id));

function onGroupChange(g: string | null): void {
  if (g) void batch('moveSessionsToGroup', { groupId: g });
}

function onSelectionChange(rows: SessionRow[]): void {
  selected.value = rows;
}

async function batch(action: string, extra: Record<string, unknown> = {}): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    const data = await gql<{ result: BatchResult }>(
      `mutation($ids: [ID!]!, $reason: String, $groupId: ID) {
        result: ${action}(ids: $ids, reason: $reason, groupId: $groupId) { count }
      }`,
      { ids: selectedIds.value, reason: null, groupId: null, ...extra },
    );
    ElMessage.success(t('batch.done', { n: data.result.count }));
    selected.value = [];
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function kickSelected(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    await ElMessageBox.confirm(t('batch.kickConfirm'), t('batch.kickTitle'), {
      type: 'warning',
      confirmButtonText: t('batch.kickConfirmBtn'),
    });
  } catch {
    return;
  }
  try {
    const data = await gql<{ kickSessions: KickResult[] }>(
      `mutation($ids: [ID!]!) { kickSessions(ids: $ids) { id ok reason } }`,
      { ids: selectedIds.value },
    );
    const ok = data.kickSessions.filter((r) => r.ok).length;
    const failed = data.kickSessions.filter((r) => !r.ok);
    ElMessage.success(t('batch.kickDone', { n: ok }));
    if (failed.length > 0) ElMessage.warning(`${failed.length} ${t('batch.kickFailed')}: ${failed[0]?.reason ?? ''}`);
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function exportSelected(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    const data = await gql<{ result: ExportResult }>(
      `mutation($ids: [ID!]!) { result: exportSessions(ids: $ids) { json } }`,
      { ids: selectedIds.value },
    );
    const blob = new Blob([data.result.json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sessions-export.json';
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/* v0.11.8：批量操作收进「更多」下拉，命令分发到既有 handler */
function onBatchCommand(command: string): void {
  if (command === 'exportResponses') void exportResponsesSelected();
  else if (command === 'banDevices') void banDevicesSelected();
  else if (command === 'banSessions') void batch('batchBanSessions', { reason: 'batch' });
  else if (command === 'unbanSessions') void batch('batchUnbanSessions');
  else if (command === 'kick') void kickSelected();
  else if (command === 'moveOut') void batch('moveSessionsToGroup', { groupId: null });
  else if (command === 'export') void exportSelected();
}

/* ---------------------------- F9.1：批量与查看入口 ---------------------------- */
function openCredentials(row: SessionRow): void {
  credentialRow.value = row;
  credentialOpen.value = true;
}

/** 单条 / 多选跳流量页：兼容既有 ?userName=，多选额外带 userNames 与 deviceKeys */
function trafficQuery(rows: SessionRow[]): Record<string, string> {
  const names = [...new Set(rows.map((r) => r.userName).filter((n): n is string => !!n))];
  const devices = [...new Set(rows.map((r) => r.deviceKey).filter((k): k is string => !!k))];
  const query: Record<string, string> = {};
  if (names.length === 1) query.userName = names[0];
  else if (names.length > 1) query.userNames = names.join(',');
  if (devices.length > 0) query.deviceKeys = devices.join(',');
  return query;
}

function viewTraffic(row?: SessionRow): void {
  const targets = row ? [row] : selected.value;
  if (targets.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  void router.push({ path: '/traffic', query: trafficQuery(targets) });
}

async function exportResponsesSelected(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    const json = await exportSessionsResponses(selectedIds.value);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadText(`sessions-responses-${stamp}.json`, json);
    ElMessage.success(t('sessionBatch.responsesDone'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function banDevicesSelected(): Promise<void> {
  if (selectedIds.value.length === 0) {
    ElMessage.warning(t('batch.selectFirst'));
    return;
  }
  try {
    await ElMessageBox.confirm(
      t('sessionBatch.banDevicesConfirm', { n: selectedIds.value.length }),
      t('sessionBatch.banDevicesTitle'),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  let reason = '';
  try {
    const res = await ElMessageBox.prompt(t('sessions.banReason'), t('sessionBatch.banDevicesTitle'), {
      inputPlaceholder: t('sessionBatch.banReasonPlaceholder'),
    });
    reason = res.value ?? '';
  } catch {
    /* 取消填原因时仍继续封禁，只是不带原因 */
  }
  try {
    const result = await banSessionDevices(selectedIds.value, reason);
    ElMessage.success(t('sessionBatch.banDevicesDone', { n: result.count }));
    selected.value = [];
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/**
 * F10.1 页内 Tab：会话 / IP 身份，状态走 ?tab=（旧 /users、/ip-identities 等路由
 * 由 router redirect 到对应 query，无死链）。
 */
const pageTab = useQueryTab('tab', ['sessions', 'ip'], 'sessions');

const SESSIONS_TABS = [
  { to: '/sessions?tab=sessions', key: 'nav.sessions' },
  { to: '/sessions?tab=ip', key: 'nav.ipIdentities' },
];

/* ---------------------------- F10.8 会话多选（移动端卡片也支持批量） ---------------------------- */
function toggleSelectRow(row: SessionRow): void {
  const i = selected.value.findIndex((r) => r.id === row.id);
  if (i >= 0) selected.value.splice(i, 1);
  else selected.value.push(row);
}

function isRowSelected(row: SessionRow): boolean {
  return selected.value.some((r) => r.id === row.id);
}

function selectAllRows(): void {
  selected.value = selected.value.length === rows.value.length ? [] : [...rows.value];
}

onMounted(load);
</script>

<template>
  <div>
    <PageHeader v-if="pageTab === 'sessions'" :title="t('sessions.title')" :subtitle="t('sessions.hint')">
      <template #actions>
        <span class="pill">{{ t('sessions.totalCount', { n: total }) }}</span>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ t('common.refresh') }}
        </button>
      </template>
    </PageHeader>

    <SectionTabs :items="SESSIONS_TABS" :active="`/sessions?tab=${pageTab}`" />

    <!-- ============ Tab 2：IP 身份（原 /ip-identities 独立页下沉） ============ -->
    <IpIdentitiesView v-if="pageTab === 'ip'" />

    <!-- ============ Tab 1：会话列表 ============ -->
    <template v-else>
    <!-- 批量工具条（含 F10.8 全选） -->
    <div class="card batch-card">
      <div class="batch-bar">
        <span class="label">{{ t('batch.title') }} ({{ selectedIds.length }})</span>
        <button class="btn btn--sm" @click="selectAllRows">
          {{ selectedIds.length === rows.length && rows.length > 0 ? t('batch.clear') : t('batch.selectAll') }}
        </button>
        <button class="btn btn--sm" :disabled="!selectedIds.length" @click="viewTraffic()">
          {{ t('batch.viewTraffic') }}
        </button>
        <el-select
          :placeholder="t('batch.moveToGroup')"
          clearable
          class="batch-select"
          @change="onGroupChange"
        >
          <el-option v-for="g in userGroups" :key="g.id" :label="g.name" :value="g.id" />
        </el-select>
        <!-- v0.11.8：大量批量操作收进「更多」下拉，工具条保持清爽 -->
        <ElDropdown trigger="click" @command="onBatchCommand">
          <button class="btn btn--sm" type="button" :disabled="!selectedIds.length">
            <LucideIcon name="ellipsis" :size="13" />
            {{ t('common.more') }}
          </button>
          <template #dropdown>
            <ElDropdownMenu>
              <ElDropdownItem command="exportResponses">{{ t('batch.exportResponses') }}</ElDropdownItem>
              <ElDropdownItem command="export">{{ t('batch.export') }}</ElDropdownItem>
              <ElDropdownItem command="banSessions">{{ t('sessions.ban') }}</ElDropdownItem>
              <ElDropdownItem command="unbanSessions">{{ t('sessions.unban') }}</ElDropdownItem>
              <ElDropdownItem command="banDevices">{{ t('sessionBatch.banDevices') }}</ElDropdownItem>
              <ElDropdownItem command="moveOut">{{ t('batch.moveOut') }}</ElDropdownItem>
              <ElDropdownItem command="kick" divided>{{ t('batch.kick') }}</ElDropdownItem>
            </ElDropdownMenu>
          </template>
        </ElDropdown>
      </div>
    </div>

    <!-- 桌面表格 -->
    <div v-if="!isMobile" class="card table-card">
      <el-table :data="rows" @selection-change="onSelectionChange">
        <el-table-column type="selection" width="44" />
        <!-- 全部列用 min-width：总和小于容器时按比例铺满，大于容器时出横向滚动条 -->
        <el-table-column :label="t('sessions.account')" min-width="150">
          <template #default="{ row }">
            <div class="acc">
              <!-- F12.2：UID 为主（mono 置顶），userName 为副行 -->
              <el-tooltip :content="row.accountKey || ''" placement="top" :disabled="(row.accountKey ?? '').length <= 48">
                <span class="acc-name mono ellipsis">{{ uidText(row) }}</span>
              </el-tooltip>
              <span v-if="row.userName && row.accountKey" class="acc-sub ellipsis">{{ row.userName }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column :label="t('sessions.deviceKey')" min-width="210">
          <template #default="{ row }">
            <div v-if="row.deviceKey" class="key-cell">
              <span class="mono ellipsis key-text">{{ row.deviceKey }}</span>
              <!-- F10.2：复制按钮图标化 -->
              <CopyIcon :value="row.deviceKey" :label="t('sessions.copyKey')" />
            </div>
            <span v-else class="muted">{{ t('common.none') }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('sessions.source')" min-width="84">
          <template #default="{ row }"><span class="pill">{{ row.source }}</span></template>
        </el-table-column>
        <el-table-column :label="t('sessions.token')" min-width="76">
          <template #default>
            <span class="mono muted">***</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('sessions.lastSeen')" min-width="106">
          <template #default="{ row }">
            <span class="mono" :title="formatTime(row.lastSeenAt)">{{ formatRelative(row.lastSeenAt) }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('sessions.status')" min-width="96">
          <template #default="{ row }">
            <span class="pill" :class="statusClass(row)">{{ statusText(row) }}</span>
            <span v-if="row.banReason" class="mono muted ban-reason ellipsis" :title="row.banReason">
              {{ row.banReason }}
            </span>
          </template>
        </el-table-column>
        <el-table-column :label="t('sessions.actions')" min-width="112" align="right">
          <template #default="{ row }">
            <SessionActions
              :row="row"
              :busy="busyId === row.id"
              @command="onCommand($event, row)"
            />
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty">{{ t('sessions.empty') }}</div>
        </template>
      </el-table>
    </div>

    <!-- 移动卡片 -->
    <div v-else class="cards">
      <div v-if="rows.length === 0 && !loading" class="card card--tight empty">{{ t('sessions.empty') }}</div>
      <article v-for="row in rows" :key="row.id" class="s-card">
        <div class="s-head">
          <!-- F10.8：移动端行选择，触达面积 ≥36px -->
          <label class="s-check" @click.stop>
            <input type="checkbox" :checked="isRowSelected(row)" @change="toggleSelectRow(row)" />
          </label>
          <!-- F12.2：UID 为主键（mono），userName 副行 -->
          <el-tooltip :content="row.accountKey || ''" placement="top" :disabled="(row.accountKey ?? '').length <= 48">
            <span class="s-account mono ellipsis">{{ uidText(row) }}</span>
          </el-tooltip>
          <span class="pill" :class="statusClass(row)">{{ statusText(row) }}</span>
        </div>
        <div v-if="row.userName && row.accountKey" class="s-kv">
          <span class="label">{{ t('credentials.userName') }}</span>
          <span class="ellipsis">{{ row.userName }}</span>
        </div>
        <div class="s-kv">
          <span class="label">{{ t('sessions.deviceKey') }}</span>
          <div v-if="row.deviceKey" class="key-cell">
            <span class="mono ellipsis key-text">{{ row.deviceKey }}</span>
            <CopyIcon :value="row.deviceKey" :label="t('sessions.copyKey')" />
          </div>
          <span v-else class="mono muted">{{ t('common.none') }}</span>
        </div>
        <div class="s-kv">
          <span class="label">{{ t('sessions.source') }}</span>
          <span class="mono">{{ row.source }}</span>
        </div>
        <div class="s-kv">
          <span class="label">{{ t('sessions.token') }}</span>
          <span class="mono muted">***</span>
        </div>
        <div class="s-kv">
          <span class="label">{{ t('sessions.lastSeen') }}</span>
          <span class="mono" :title="formatTime(row.lastSeenAt)">{{ formatRelative(row.lastSeenAt) }}</span>
        </div>
        <div v-if="row.banReason" class="s-reason mono">{{ row.banReason }}</div>
        <div class="s-actions">
          <!-- v0.10.3：与桌面共用同一个操作下拉，杜绝两套逻辑漂移 -->
          <SessionActions :row="row" :busy="busyId === row.id" @command="onCommand($event, row)" />
        </div>
      </article>
    </div>

    <SessionCredentialDialog v-model="credentialOpen" :session="credentialRow" />
    </template>
  </div>
</template>

<style scoped>
.batch-card {
  padding: 10px 14px;
  margin-bottom: 12px;
  /* 操作栏吸顶：不透出下方表格内容，避免文字重叠 */
  position: sticky;
  top: 8px;
  z-index: 6;
  background: var(--surface);
  box-shadow: var(--shadow-card);
}
.batch-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  background: var(--surface);
  border-radius: 12px;
}
.batch-select {
  width: 150px;
}
.table-card {
  padding: 10px 18px 12px;
  /* 极端窄屏：宁可让卡片横向滚动，也不要把末列裁掉 */
  overflow-x: auto;
  overflow-y: hidden;
}
.acc {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.acc-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}
.acc-sub {
  font-size: 10.5px;
  margin-top: 2px;
  color: var(--muted);
}
.key-btn {
  max-width: 100%;
  padding: 3px 6px;
  margin-left: -6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-2);
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
}
.key-btn:hover {
  background: var(--hover-bg);
  color: var(--accent);
}
.ban-reason {
  display: block;
  font-size: 10.5px;
  margin-top: 3px;
  max-width: 120px;
}
.cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.s-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 16px;
  padding: 13px 14px;
  box-shadow: var(--shadow-soft);
}
.s-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
/* F10.8：移动端行选择框，触达面积 ≥36px */
.s-check {
  flex: none;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  margin: -6px 0 0 -6px;
  cursor: pointer;
}
.s-check input {
  width: 17px;
  height: 17px;
  accent-color: var(--accent);
  cursor: pointer;
}
.s-account {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
}
.s-kv {
  display: grid;
  grid-template-columns: 78px minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 3px 0;
}
.s-kv .mono {
  font-size: 11.5px;
  color: var(--ink-2);
  min-width: 0;
}
.s-reason {
  margin-top: 8px;
  padding: 6px 9px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--bad) 7%, var(--surface));
  color: var(--bad);
  font-size: 11px;
  word-break: break-all;
}
.s-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 10px;
}
.spin {
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
