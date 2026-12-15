<script setup lang="ts">
import { computed, h, onMounted, ref } from 'vue';
import { NButton, NDataTable, NDropdown, NInput, NModal, NRadio, NRadioGroup, NSelect, NSwitch, NTag, NTooltip } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { banIp, banIps, deleteDeviceIdentity, gqlBatch, tagIps, unbanIp, unbanIps, whitelistIps } from '../api';
import { t } from '../i18n';
import { useMediaQuery } from '../composables/useMedia';
import { formatRelative, formatTime } from '../utils/time';
import { truncateIdentity } from '../utils/identity-display';
import type { IpIdentityRange, IpIdentityRow } from '../types';

/** 表格在 <768px 时退化为卡片列表（比 900px 的侧栏断点更窄，平板仍用表格） */
const isNarrow = useMediaQuery('(max-width: 767px)');

const RANGES: Array<{ value: IpIdentityRange; labelKey: string }> = [
  { value: '1h', labelKey: 'ipIdentity.range1h' },
  { value: '24h', labelKey: 'ipIdentity.range24h' },
  { value: '7d', labelKey: 'ipIdentity.range7d' },
  { value: '30d', labelKey: 'ipIdentity.range30d' },
];

const range = ref<IpIdentityRange>('24h');
const keyword = ref('');
const onlyBound = ref(false);
/** F10.21 地域筛选（服务端过滤）：国家多选（逗号分隔 ISO 码）+ 地区名 */
const countriesText = ref('');
const regionText = ref('');
/** F10.27 反查：配置开关（未配置置灰入口） */
const deviceLookupEnabled = ref(false);
/** F10.3：服务端排序（lastSeen | count | ip | tag；desc）。空串=默认顺序 */
const sortField = ref('');
/** 排序字段下拉（Naive NSelect options；clearable 时值为 null） */
const sortOptions = computed(() => [
  { label: t('ipIdentity.lastSeen'), value: 'lastSeen' },
  { label: t('ipIdentity.count'), value: 'count' },
  { label: 'IP', value: 'ip' },
  { label: t('ipBatch.tag'), value: 'tag' },
]);
const rows = ref<IpIdentityRow[]>([]);
/** 本机地址：封禁等于把自己锁死，按钮直接禁用（服务端仍会二次拦截） */
const localIps = ref<string[]>([]);
const loading = ref(false);
const busyIp = ref<string | null>(null);

/** F9.2：多选 IP（四项批量操作共用） */
const selectedIps = ref<string[]>([]);
const batchBanOpen = ref(false);
const batchBanReason = ref('');
const batchBanMethod = ref<'drop' | 'status403'>('drop');

/** 占比条分母：当前列表最大值（同一时间窗口内横向可比） */
const maxCount = computed(() => rows.value.reduce((m, r) => Math.max(m, r.count), 0) || 1);

async function load(): Promise<void> {
  loading.value = true;
  try {
    // 合并为一次请求：身份列表 + 本机地址（用于禁用封禁按钮）+ 反查开关
    const [list, locals, cfg] = await gqlBatch<
      [IpIdentityRow[], string[], { deviceLookupEnabled: boolean }]
    >([
      {
        query: `query IpIdentities($range: String, $keyword: String, $onlyBound: Boolean, $take: Int, $filter: IpIdentityFilterInput, $sort: IpIdentitySortInput) {
          ipIdentities(range: $range, keyword: $keyword, onlyBound: $onlyBound, take: $take, filter: $filter, sort: $sort) {
            ip count lastSeen geo userName accountKey banned banExpiresAt tag whitelisted
            users { userName accountKey lastSeen }
          }
        }`,
        variables: {
          range: range.value,
          keyword: keyword.value.trim() || null,
          onlyBound: onlyBound.value,
          take: 200,
          filter: {
            countries: countriesText.value
              .split(',')
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean),
            region: regionText.value.trim() || null,
          },
          sort: sortField.value ? { field: sortField.value, order: 'desc' } : null,
        },
      },
      { query: `query { localMachineIps }` },
      { query: `query { config { deviceLookupEnabled } }` },
    ]);
    rows.value = list;
    localIps.value = locals;
    deviceLookupEnabled.value = cfg.deviceLookupEnabled === true;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

function setRange(next: IpIdentityRange): void {
  if (range.value === next) return;
  range.value = next;
  void load();
}

function isLocal(ip: string): boolean {
  return localIps.value.includes(ip);
}

function isBound(row: IpIdentityRow): boolean {
  return Boolean(row.userName) || Boolean(row.accountKey);
}

/**
 * F12.2：UID（accountKey）为主键——渲染过滤（存量加密串不展示）+ 超长截断。
 * 存量条目 accountKey 可能是 userName（旧口径，不回写），此时回退展示该值。
 */
function uidOf(row: IpIdentityRow): string {
  return truncateIdentity(row.accountKey) || truncateIdentity(row.userName) || '';
}

/** F12.2：userName 副行（同样过渲染过滤） */
function nameOf(row: IpIdentityRow): string {
  return truncateIdentity(row.userName) || '';
}

/** F12.2：绑定用户单项的主键文本（UID 优先，渲染过滤同上） */
function userPrimary(u: { userName?: string | null; accountKey?: string | null }): string {
  return truncateIdentity(u.accountKey) || truncateIdentity(u.userName) || '';
}

/**
 * v0.10.0 D2：同 IP 的全部绑定用户都要显示，不能再「只剩一个」。
 * 去重键用 accountKey（唯一身份），而不是 userName（多人可能同名）；
 * 主行已显示的那个按 accountKey 排除，其余全部列出（上限 20，避免极端数据撑爆 UI）。
 */
function extraUsers(row: IpIdentityRow): Array<{ userName: string | null; accountKey: string | null; lastSeen: string }> {
  const users = row.users ?? [];
  const seen = new Set<string>();
  const out: Array<{ userName: string | null; accountKey: string | null; lastSeen: string }> = [];
  for (const u of users) {
    const key = u.accountKey || u.userName || '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // 主行已用 accountKey/userName 展示了最近那个，这里跳过它
    if (row.accountKey && key === row.accountKey) continue;
    if (!row.accountKey && row.userName && key === row.userName) continue;
    out.push(u);
    if (out.length >= 20) break;
  }
  return out;
}

/** 已绑定行加绿色左边线 + 轻微高亮；已封禁行再叠一层红色调 */
function rowClass({ row }: { row: IpIdentityRow }): string {
  const classes: string[] = [];
  if (isBound(row)) classes.push('ip-bound');
  if (row.banned) classes.push('ip-banned');
  return classes.join(' ');
}

function ratio(row: IpIdentityRow): number {
  return Math.max(2, Math.round((row.count / maxCount.value) * 100));
}

/** 封禁：弹窗输入原因 + 选择处置方式（缺省走全局默认），随后刷新列表 */
const banDialogIp = ref('');
const banDialogOpen = ref(false);
const banReason = ref('');
const banMethod = ref<'drop' | 'status403'>('drop');

function openBan(row: IpIdentityRow): void {
  if (isLocal(row.ip)) {
    ElMessage.warning(t('ipIdentity.localBanBlocked'));
    return;
  }
  banDialogIp.value = row.ip;
  banReason.value = '';
  banMethod.value = 'drop';
  banDialogOpen.value = true;
}

async function confirmBan(): Promise<void> {
  const ip = banDialogIp.value;
  if (!ip) return;
  busyIp.value = ip;
  try {
    await banIp(ip, banReason.value, banMethod.value);
    banDialogOpen.value = false;
    ElMessage.success(t('ipIdentity.banDone'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyIp.value = null;
  }
}

async function unban(row: IpIdentityRow): Promise<void> {
  try {
    await ElMessageBox.confirm(t('ipIdentity.unbanConfirm', { ip: row.ip }), t('ipIdentity.unban'), {
      type: 'warning',
      confirmButtonText: t('ipIdentity.unban'),
      cancelButtonText: t('common.cancel'),
    });
  } catch {
    return;
  }
  busyIp.value = row.ip;
  try {
    await unbanIp(row.ip);
    ElMessage.success(t('ipIdentity.unbanDone'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyIp.value = null;
  }
}

/* v0.11.8：IP 批量操作收进「更多」下拉 */
const ipBatchOptions = computed(() => [
  { label: t('ipBatch.ban'), key: 'ban' },
  { label: t('ipBatch.unban'), key: 'unban' },
  { label: t('ipBatch.tag'), key: 'tag' },
  { label: t('ipBatch.whitelist'), key: 'whitelist' },
  { label: t('ipBatch.unwhitelist'), key: 'unwhitelist' },
]);

function onIpBatchCommand(command: string): void {
  if (command === 'ban') openBatchBan();
  else if (command === 'unban') void batchUnban();
  else if (command === 'tag') void batchTag();
  else if (command === 'whitelist') void batchWhitelist(true);
  else if (command === 'unwhitelist') void batchWhitelist(false);
}

/* ---------------------------- F9.2：四项批量操作 ---------------------------- */
function toggleIp(ip: string): void {
  const i = selectedIps.value.indexOf(ip);
  if (i >= 0) selectedIps.value.splice(i, 1);
  else selectedIps.value.push(ip);
}

function selectAllIps(): void {
  selectedIps.value =
    selectedIps.value.length === rows.value.length ? [] : rows.value.map((r) => r.ip);
}

function needSelection(): boolean {
  if (selectedIps.value.length > 0) return false;
  ElMessage.warning(t('ipBatch.selectFirst'));
  return true;
}

async function runBatch(action: () => Promise<{ count: number }>): Promise<void> {
  busyIp.value = '@batch';
  try {
    const result = await action();
    ElMessage.success(t('ipBatch.done', { n: result.count }));
    selectedIps.value = [];
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busyIp.value = null;
  }
}

function openBatchBan(): void {
  if (needSelection()) return;
  batchBanReason.value = '';
  batchBanMethod.value = 'drop';
  batchBanOpen.value = true;
}

async function confirmBatchBan(): Promise<void> {
  batchBanOpen.value = false;
  await runBatch(() => banIps(selectedIps.value, batchBanMethod.value));
}

async function batchUnban(): Promise<void> {
  if (needSelection()) return;
  try {
    await ElMessageBox.confirm(
      t('ipBatch.unbanConfirm', { n: selectedIps.value.length }),
      t('ipBatch.unban'),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  await runBatch(() => unbanIps(selectedIps.value));
}

async function batchTag(): Promise<void> {
  if (needSelection()) return;
  let tag = '';
  try {
    const res = await ElMessageBox.prompt(t('ipBatch.tagPrompt'), t('ipBatch.tagTitle'), {
      inputPlaceholder: t('ipBatch.tagPrompt'),
    });
    tag = res.value ?? '';
  } catch {
    return;
  }
  await runBatch(() => tagIps(selectedIps.value, tag));
}

async function batchWhitelist(enabled: boolean): Promise<void> {
  if (needSelection()) return;
  try {
    await ElMessageBox.confirm(
      enabled
        ? t('ipBatch.whitelistConfirm', { n: selectedIps.value.length })
        : t('ipBatch.unwhitelistConfirm', { n: selectedIps.value.length }),
      enabled ? t('ipBatch.whitelist') : t('ipBatch.unwhitelist'),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  await runBatch(() => whitelistIps(selectedIps.value, enabled));
}

/* ---------------------------- v0.10.0：deviceId 反查已自动化 ---------------------------- */
/** 反查现已在响应发生时由服务端自动执行（identityMerge.resolve）；手动入口移除。
 *  此处保留输入框仅为「删除设备身份记录」（F12.4）提供 deviceId。 */
const lookupDeviceId = ref('');

/* ---------------------------- F12.4：删除设备身份记录 ---------------------------- */
const deletingIdentity = ref(false);

/** 删除 deviceId 对应的 DeviceIdentity 行（二次确认），成功后刷新列表 */
async function deleteIdentityRecord(): Promise<void> {
  const id = lookupDeviceId.value.trim();
  if (!id) {
    ElMessage.warning(t('deviceLookup.inputRequired'));
    return;
  }
  try {
    await ElMessageBox.confirm(t('deviceLookup.deleteConfirm', { id }), t('deviceLookup.delete'), {
      type: 'warning',
      confirmButtonText: t('deviceLookup.delete'),
      cancelButtonText: t('common.cancel'),
    });
  } catch {
    return;
  }
  deletingIdentity.value = true;
  try {
    const ok = await deleteDeviceIdentity(id);
    if (ok) {
      ElMessage.success(t('deviceLookup.deleteDone'));
      lookupDeviceId.value = '';
      await load();
    } else {
      ElMessage.warning(t('deviceLookup.deleteMissing'));
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    deletingIdentity.value = false;
  }
}

/* ---------------------- 桌面表格列定义（Naive UI DataTable） ---------------------- */
const columns = computed<DataTableColumns<IpIdentityRow>>(() => [
  {
    title: '',
    key: 'check',
    width: 44,
    render: (row) =>
      h('input', {
        type: 'checkbox',
        checked: selectedIps.value.includes(row.ip),
        onChange: () => toggleIp(row.ip),
      }),
  },
  {
    title: t('ipIdentity.ip'),
    key: 'ip',
    minWidth: 170,
    render: (row) => h('span', { class: 'mono ip' }, row.ip),
  },
  {
    title: t('ipIdentity.count'),
    key: 'count',
    minWidth: 180,
    render: (row) =>
      h('div', { class: 'count-cell' }, [
        h('span', { class: 'count mono' }, String(row.count)),
        h('span', { class: 'bar' }, [h('i', { style: { width: `${ratio(row)}%` } })]),
      ]),
  },
  {
    title: t('ipIdentity.lastSeen'),
    key: 'lastSeen',
    width: 130,
    render: (row) => h('span', { title: formatTime(row.lastSeen) }, formatRelative(row.lastSeen)),
  },
  {
    title: t('ipIdentity.geo'),
    key: 'geo',
    minWidth: 130,
    render: (row) => h('span', { class: row.geo ? '' : 'muted' }, row.geo || t('common.none')),
  },
  {
    title: t('ipIdentity.identity'),
    key: 'identity',
    minWidth: 190,
    render: (row) => {
      const nodes: Array<unknown> = [];
      if (uidOf(row)) {
        nodes.push(
          h('div', { class: 'identity-cell' }, [
            h(
              NTooltip,
              { placement: 'top', disabled: (row.accountKey ?? '').length <= 48 },
              {
                trigger: () => h(NTag, { type: 'success', size: 'small', class: 'mono uid-tag' }, { default: () => uidOf(row) }),
                default: () => row.accountKey || uidOf(row),
              },
            ),
            nameOf(row) ? h('span', { class: 'sub-name' }, nameOf(row)) : null,
          ]),
        );
      }
      for (const u of extraUsers(row)) {
        nodes.push(
          h(
            NTooltip,
            {
              key: `d-${u.accountKey ?? ''}-${u.userName ?? ''}`,
              placement: 'top',
            },
            {
              trigger: () =>
                h(
                  NTag,
                  { type: 'info', size: 'small', bordered: true, class: 'table-tag mono' },
                  { default: () => userPrimary(u) },
                ),
              default: () => (u.userName ? `${u.userName} · ${formatTime(u.lastSeen)}` : formatTime(u.lastSeen)),
            },
          ),
        );
      }
      if (!uidOf(row) && !extraUsers(row).length) {
        nodes.push(h('span', { class: 'unknown-tag' }, t('ipIdentity.unknown')));
      }
      if (row.whitelisted) {
        nodes.push(h(NTag, { type: 'warning', size: 'small', class: 'table-tag' }, { default: () => t('ipBatch.whitelisted') }));
      }
      if (row.tag) {
        nodes.push(h('span', { class: 'tag-chip mono' }, row.tag));
      }
      return h('div', { class: 'identity-wrap' }, nodes as never);
    },
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 130,
    fixed: 'right',
    render: (row) => {
      const busy = busyIp.value === row.ip;
      if (row.banned) {
        return h('div', { class: 'action-cell' }, [
          h(NTag, { type: 'error', size: 'small', class: 'ban-tag' }, { default: () => t('ipIdentity.banned') }),
          h(
            NButton,
            { text: true, type: 'primary', loading: busy, onClick: () => unban(row) },
            { default: () => t('ipIdentity.unban') },
          ),
        ]);
      }
      return h(
        NButton,
        {
          text: true,
          type: 'error',
          loading: busy,
          disabled: isLocal(row.ip),
          title: isLocal(row.ip) ? t('ipIdentity.localBanBlocked') : '',
          onClick: () => openBan(row),
        },
        { default: () => (isLocal(row.ip) ? t('ipIdentity.local') : t('ipIdentity.ban')) },
      );
    },
  },
]);

onMounted(load);
</script>

<template>
  <div>
    <PageHeader :title="t('ipIdentity.title')" :subtitle="t('ipIdentity.subtitle')">
      <template #actions>
        <span class="pill">{{ t('ipIdentity.total', { n: rows.length }) }}</span>
        <button class="btn" :disabled="loading" @click="load">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ t('common.refresh') }}
        </button>
      </template>
    </PageHeader>

    <!-- 筛选栏：时间范围 chips + 搜索 + 仅看已绑定 + 地域筛选（F10.21 服务端过滤） -->
    <div class="filters">
      <div class="chips">
        <button
          v-for="r in RANGES"
          :key="r.value"
          type="button"
          class="chip"
          :class="{ on: range === r.value }"
          @click="setRange(r.value)"
        >
          {{ t(r.labelKey) }}
        </button>
      </div>
      <div class="filter-right">
        <NInput
          v-model:value="keyword"
          class="search"
          clearable
          :placeholder="t('ipIdentity.keyword')"
          @keyup.enter="load"
          @clear="load"
        />
        <NInput
          v-model:value="countriesText"
          class="geo-input mono"
          clearable
          :placeholder="t('ipIdentity.countriesPh')"
          @keyup.enter="load"
          @clear="load"
        />
        <NInput
          v-model:value="regionText"
          class="geo-input"
          clearable
          :placeholder="t('ipIdentity.regionPh')"
          @keyup.enter="load"
          @clear="load"
        />
        <label class="bound-switch">
          <NSwitch v-model:value="onlyBound" size="small" @update:value="load" />
          <span>{{ t('ipIdentity.onlyBound') }}</span>
        </label>
        <!-- F10.3：服务端排序 -->
        <NSelect
          v-model:value="sortField"
          :options="sortOptions"
          clearable
          class="sort-select"
          :placeholder="t('ipIdentity.sortBy')"
          @update:value="load"
        />
      </div>
    </div>

    <!-- v0.10.0：deviceId 反查已改为响应发生时自动进行，移除手动反查入口。
         此处仅保留「删除设备身份记录」（F12.4），用于清理错误绑定的身份。 -->
    <div class="card lookup-card">
      <div class="lookup-row">
        <span class="lookup-title">{{ t('deviceLookup.deleteTitle') }}</span>
        <span class="lookup-input">
          <NInput
            v-model:value="lookupDeviceId"
            class="mono"
            :placeholder="t('deviceLookup.placeholder')"
          />
        </span>
        <NButton
          type="error"
          ghost
          :loading="deletingIdentity"
          :disabled="!lookupDeviceId.trim()"
          @click="deleteIdentityRecord"
        >
          {{ t('deviceLookup.delete') }}
        </NButton>
      </div>
      <p class="hint lookup-hint">{{ t('deviceLookup.deleteHint') }}</p>
    </div>

    <p class="hint">{{ t('ipIdentity.hint') }}</p>

    <!-- F9.2：四项批量操作 -->
    <div class="batch-bar">
      <span class="batch-title">{{ t('ipBatch.title') }}</span>
      <span class="pill">{{ t('ipBatch.selected', { n: selectedIps.length }) }}</span>
      <button class="btn btn--sm" @click="selectAllIps">
        {{ selectedIps.length === rows.length && rows.length > 0 ? t('batch.clear') : t('batch.selectAll') }}
      </button>
      <!-- v0.11.8：批量操作收进「更多」下拉 -->
      <NDropdown trigger="click" :options="ipBatchOptions" @select="onIpBatchCommand">
        <button class="btn btn--sm" type="button" :disabled="!selectedIps.length">
          <LucideIcon name="ellipsis" :size="13" />
          {{ t('common.more') }}
        </button>
      </NDropdown>
      <span class="hint batch-hint">{{ t('ipBatch.skippedLocal') }}</span>
    </div>

    <!-- 移动端：卡片列表 -->
    <div v-if="isNarrow" class="cards" v-loading="loading">
      <div v-for="row in rows" :key="row.ip" class="card-row" :class="rowClass({ row })">
        <div class="cr-head">
          <label class="ip-check" @click.stop>
            <input type="checkbox" :checked="selectedIps.includes(row.ip)" @change="toggleIp(row.ip)" />
          </label>
          <span class="mono ip">{{ row.ip }}</span>
          <NTag v-if="row.banned" type="error" size="small">{{ t('ipIdentity.banned') }}</NTag>
          <NTag v-else-if="isBound(row)" type="success" size="small">{{ t('ipIdentity.boundTag') }}</NTag>
          <NTag v-if="row.whitelisted" type="warning" size="small">{{ t('ipBatch.whitelisted') }}</NTag>
        </div>
        <div class="cr-meta">
          <span class="mono">{{ t('ipIdentity.count') }} · {{ row.count }}</span>
          <span class="muted">{{ formatRelative(row.lastSeen) }}</span>
          <span v-if="row.tag" class="tag-chip mono">{{ row.tag }}</span>
        </div>
        <div class="cr-identity">
          <!-- F12.2：UID 为主键（mono 置顶），userName 为副行 -->
          <template v-if="uidOf(row)">
            <NTag type="success" size="small" class="mono">{{ uidOf(row) }}</NTag>
            <span v-if="nameOf(row)" class="sub-name">{{ nameOf(row) }}</span>
          </template>
          <!-- F10.9：同 IP 多用户绑定的其余用户 -->
          <NTag
            v-for="u in extraUsers(row)"
            :key="`${u.accountKey ?? ''}-${u.userName ?? ''}`"
            type="info"
            size="small"
            :bordered="false"
            class="mono"
          >{{ userPrimary(u) }}</NTag>
          <span v-if="!uidOf(row) && !extraUsers(row).length" class="muted">{{ t('ipIdentity.unknown') }}</span>
        </div>
        <div class="cr-foot">
          <span class="muted small">{{ row.geo || t('common.none') }}</span>
          <NButton
            v-if="row.banned"
            size="small"
            :loading="busyIp === row.ip"
            @click="unban(row)"
          >
            {{ t('ipIdentity.unban') }}
          </NButton>
          <NButton
            v-else
            size="small"
            type="error"
            ghost
            :loading="busyIp === row.ip"
            :disabled="isLocal(row.ip)"
            :title="isLocal(row.ip) ? t('ipIdentity.localBanBlocked') : ''"
            @click="openBan(row)"
          >
            {{ isLocal(row.ip) ? t('ipIdentity.local') : t('ipIdentity.ban') }}
          </NButton>
        </div>
      </div>
      <div v-if="rows.length === 0 && !loading" class="empty">{{ t('ipIdentity.empty') }}</div>
    </div>

    <!-- 桌面端：表格 -->
    <div v-else class="table-card">
      <NDataTable
        :columns="columns"
        :data="rows"
        :row-key="(row: IpIdentityRow) => row.ip"
        :row-class-name="(row: IpIdentityRow) => rowClass({ row })"
        :loading="loading"
        :bordered="false"
        size="small"
        :scroll-x="1050"
      />
      <div v-if="rows.length === 0 && !loading" class="empty">{{ t('ipIdentity.empty') }}</div>
    </div>

    <!-- 批量封禁弹窗：原因 + drop/403 -->
    <NModal
      :show="batchBanOpen"
      preset="card"
      :title="t('ipBatch.banTitle')"
      :style="{ width: 'min(380px, 92vw)' }"
      :bordered="false"
      @update:show="batchBanOpen = $event"
    >
      <p class="ban-dialog-ip mono">{{ t('ipBatch.selected', { n: selectedIps.length }) }}</p>
      <NInput v-model:value="batchBanReason" :placeholder="t('ipIdentity.banReasonPlaceholder')" clearable />
      <div class="label-space">{{ t('ipBatch.method') }}</div>
      <NRadioGroup v-model:value="batchBanMethod" class="ban-method">
        <NRadio value="drop">{{ t('traffic.banMethodDrop') }}</NRadio>
        <NRadio value="status403">{{ t('traffic.banMethod403') }}</NRadio>
      </NRadioGroup>
      <template #footer>
        <NButton @click="batchBanOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="error" :loading="busyIp === '@batch'" @click="confirmBatchBan">
          {{ t('ipBatch.ban') }}
        </NButton>
      </template>
    </NModal>

    <!-- 封禁弹窗：原因 + 处置方式 -->
    <NModal
      :show="banDialogOpen"
      preset="card"
      :title="t('ipIdentity.ban')"
      :style="{ width: 'min(380px, 92vw)' }"
      :bordered="false"
      @update:show="banDialogOpen = $event"
    >
      <p class="ban-dialog-ip mono">{{ banDialogIp }}</p>
      <NInput v-model:value="banReason" :placeholder="t('ipIdentity.banReasonPlaceholder')" clearable />
      <NRadioGroup v-model:value="banMethod" class="ban-method">
        <NRadio value="drop">{{ t('traffic.banMethodDrop') }}</NRadio>
        <NRadio value="status403">{{ t('traffic.banMethod403') }}</NRadio>
      </NRadioGroup>
      <template #footer>
        <NButton @click="banDialogOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="error" :loading="!!busyIp" @click="confirmBan">{{ t('ipIdentity.ban') }}</NButton>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.batch-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: var(--sp-3) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  box-shadow: var(--shadow-soft);
}
.batch-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--ink);
}
.batch-hint {
  flex-basis: 100%;
  margin: 0;
}
.ip-check {
  display: grid;
  place-items: center;
  flex: none;
}
.ip-check input,
.batch-bar input[type='checkbox'] {
  accent-color: var(--accent);
  width: 16px;
  height: 16px;
  cursor: pointer;
}
.tag-chip {
  display: inline-block;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px var(--sp-2);
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--ink-2);
  font-size: var(--text-2xs);
}
.table-tag {
  margin: 0 0 0 6px;
}
.label-space {
  margin: 10px 0 6px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.ban-dialog-ip {
  margin: 0 0 10px;
  font-size: var(--text-md);
}
.ban-method {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  margin-top: 12px;
}
.sort-select {
  width: 130px;
}
.geo-input {
  width: 160px;
}
/* F10.27 反查卡片 */
.lookup-card {
  padding: var(--sp-3) var(--sp-4);
  margin-bottom: 12px;
}
.lookup-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.lookup-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--ink);
  white-space: nowrap;
}
.lookup-input {
  flex: 1;
  min-width: 200px;
}
.lookup-result {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 10px;
  padding-top: var(--sp-3);
  border-top: 1px dashed var(--line);
}
.chip-chip {
  display: inline-flex;
  align-items: baseline;
  gap: var(--sp-2);
  padding: 3px var(--sp-2);
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--field);
  font-size: var(--text-xs);
  color: var(--ink-2);
}
/* F12.2：UID 为主（mono），userName 为副行 */
.chip-uid {
  font-weight: 600;
  color: var(--ink);
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip-name {
  color: var(--muted);
  font-size: var(--text-2xs);
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* F12.2：身份单元格 UID 主行 + userName 副行 */
.identity-cell {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
  flex-wrap: wrap;
}
.uid-tag {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-name {
  font-size: var(--text-2xs);
  color: var(--muted);
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lookup-result .grow {
  flex: 1;
}
.lookup-err {
  color: var(--bad);
}
.lookup-hint {
  margin: 8px 0 0;
}
.filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.chips {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
}
.chip {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  padding: var(--sp-1) var(--sp-3);
  border-radius: var(--ctl-radius-sm);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.chip:hover {
  color: var(--ink-2);
}
.chip.on {
  background: var(--accent-8);
  color: var(--accent);
}
.filter-right {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.search {
  width: 220px;
}
.bound-switch {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: var(--text-sm);
  color: var(--ink-2);
  white-space: nowrap;
}
.hint {
  font-size: var(--text-xs);
  color: var(--muted);
  margin: 0 0 12px;
  line-height: 1.5;
}
.table-card {
  padding: var(--sp-2) var(--sp-4) var(--sp-3);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  overflow: hidden;
  box-shadow: var(--shadow-soft);
}
.mono {
  font-family: var(--mono);
}
.ip {
  font-size: var(--text-sm);
  font-weight: 600;
}
.count-cell {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.count {
  min-width: 38px;
  font-size: var(--text-sm);
  font-weight: 600;
}
.bar {
  flex: 1;
  height: 5px;
  border-radius: 999px;
  background: var(--field);
  overflow: hidden;
}
.bar > i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--accent-24), var(--accent));
}
.unknown-tag {
  display: inline-block;
  padding: 1px var(--sp-2);
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: var(--text-2xs);
  font-weight: 600;
}
.ban-tag {
  margin-right: 6px;
}
.empty {
  padding: var(--sp-6);
  text-align: center;
  color: var(--muted);
  font-size: var(--text-sm);
}
.muted {
  color: var(--muted);
}
.small {
  font-size: var(--text-xs);
}
.spin {
  animation: ip-spin 0.9s linear infinite;
}
@keyframes ip-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 已绑定：左侧 3px 绿色描边 + 轻微底色，清晰但不刺眼 */
:deep(.n-data-table-tr.ip-bound .n-data-table-td:first-child) {
  box-shadow: inset 3px 0 0 var(--ok);
}
:deep(.n-data-table-tr.ip-bound .n-data-table-td) {
  background: color-mix(in srgb, var(--ok) 5%, var(--surface));
}
:deep(.n-data-table-tr.ip-bound:hover .n-data-table-td) {
  background: color-mix(in srgb, var(--ok) 9%, var(--surface)) !important;
}
/* 已封禁：叠加一层红色调，优先级高于绑定高亮 */
:deep(.n-data-table-tr.ip-banned .n-data-table-td) {
  background: color-mix(in srgb, var(--bad) 5%, var(--surface));
}
:deep(.n-data-table-tr.ip-banned:hover .n-data-table-td) {
  background: color-mix(in srgb, var(--bad) 9%, var(--surface)) !important;
}
.identity-wrap,
.action-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-1);
}

/* 移动端卡片 */
.cards {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.card-row {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-3);
  box-shadow: var(--shadow-soft);
}
.card-row.ip-bound {
  border-left: 3px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 5%, var(--surface));
}
.card-row.ip-banned {
  border-left: 3px solid var(--bad);
  background: color-mix(in srgb, var(--bad) 6%, var(--surface));
}
.cr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.cr-meta {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-top: 6px;
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.cr-identity {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 8px;
}
.cr-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}

@media (max-width: 767px) {
  .filter-right {
    width: 100%;
  }
  .search {
    flex: 1;
    width: auto;
    min-width: 0;
  }
  .chips {
    width: 100%;
    justify-content: space-between;
  }
  .chip {
    flex: 1;
    text-align: center;
  }
}
</style>
