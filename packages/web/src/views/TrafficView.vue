<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { NButton, NDataTable, NInput, NModal, NRadio, NRadioGroup } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import TrafficDrawer from '../components/TrafficDrawer.vue';
import TrafficFilterBar from '../components/traffic/TrafficFilterBar.vue';
import {
  RANGE_HOURS,
  type FilterCond,
  type FilterField,
  type RangeKey,
} from '../components/traffic/traffic-filter';
import { banIp, copyText, fetchTrafficPage, fetchTrafficUserOptions, gql, unbanIp } from '../api';
import { t } from '../i18n';
import { useIsMobile } from '../composables/useMedia';
import { formatCompactTime, formatMs, formatTime } from '../utils/time';
import { truncateIdentity } from '../utils/identity-display';
import { isPrivateIpText, sizeText, statusText } from '../utils/traffic-display';
import { requestUrlText } from '../utils/request-url';
import { parseRuleTrace } from '../utils/rule-trace';
import { blockReasonOf, blockSourceLabel, blockSummary } from '../utils/block-reason';
import type { TrafficFilter, TrafficRow } from '../types';

/** 每次拉取 100 条；「加载更多」按 offset 累加（不做无限滚动，避免和下拉刷新打架） */
const PAGE_SIZE = 60;

const rows = ref<TrafficRow[]>([]);
/** 上一次列表对应的服务端总数（判断「有没有新流量」的基准） */
const knownTotal = ref(0);
/** 轻量探测到的服务端总数 */
const serverTotal = ref(0);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');
const lastUpdated = ref<Date | null>(null);

/**
 * v0.10.1 流量筛选简化：不再平铺十几个控件。
 * 模型拆成两半——
 *   - keyword：唯一搜索框，默认按**路径**匹配（回车即查询）
 *   - conds：用户通过「添加筛选器」显式加的条件，以胶囊展示、可点改、可 ✕ 删
 * buildFilter 只从这两者派生请求参数，不再有第二套 UI 状态。
 */
const filters = reactive({
  keyword: '',
  /** 已添加的筛选条件（胶囊） */
  conds: [] as FilterCond[],
  userName: '',
  userNames: [] as string[],
  /** F9.1：会话页多选跳转时带入的 deviceKey 列表 */
  deviceKeys: [] as string[],
});

/** 取某个字段的第一个条件值（同字段只保留一条，改值即覆盖） */
function condValue(field: FilterField): string {
  return filters.conds.find((c) => c.field === field)?.value ?? '';
}
function condValues(field: FilterField): string[] {
  return filters.conds.filter((c) => c.field === field).map((c) => c.value);
}

/** P1：列表是否展示爬虫分数列；开启时才向后端请求 @ResolveField */
const showCrawlerScore = ref(false);
const route = useRoute();
/** F9.1：会话页批量跳转带入的筛选条件，展示成可清除的横幅 */
const hasBatchFilter = computed(() => filters.userNames.length > 0 || filters.deviceKeys.length > 0);

/** 用户筛选：远程搜索 DISTINCT userName */
const userOptions = ref<string[]>([]);
const loadingUsers = ref(false);
async function searchUsers(query: string): Promise<void> {
  loadingUsers.value = true;
  try {
    userOptions.value = await fetchTrafficUserOptions(query);
  } catch {
    userOptions.value = [];
  } finally {
    loadingUsers.value = false;
  }
}

/** 时间范围：v0.11.7 起默认「全部」（默认显示所有流量）；服务端保留 30 天。
 *  预设小时数来自 traffic-filter.ts（与筛选弹窗同一份口径）。
 *  只存选择，from 在每次查询时按当前时间计算，避免自动刷新时窗口被冻住 */
const rangeKey = ref<RangeKey>('all');
/** custom 范围：弹窗里手填的起止时间（datetime-local 文本） */
const customFrom = ref('');
const customTo = ref('');

/* IP 封禁按钮只在详情抽屉与 IP 身份页；列表行只展示「已封禁」标签：
   按钮放列表行容易误触，但封禁状态必须可见，且抽屉操作后要回传同步 */
const bannedSet = ref<Set<string>>(new Set());

async function loadBanState(): Promise<void> {
  try {
    const data = await gql<{ bannedIps: Array<{ ip: string }> }>(`query { bannedIps { ip } }`);
    bannedSet.value = new Set(data.bannedIps.map((r) => r.ip));
  } catch {
    /* 状态拉取失败不影响列表，仅标签暂缺 */
  }
}

/** 抽屉封禁/解封成功后回传：本地集合立即同步，列表标签随之刷新 */
function onBannedChange(ip: string, banned: boolean): void {
  if (banned) bannedSet.value.add(ip);
  else bannedSet.value.delete(ip);
  bannedSet.value = new Set(bannedSet.value);
}

/* ---------------------- F10.18 列表行内快捷封禁 ---------------------- */
/**
 * 来源 IP 处直接封禁/解封（与 IP 身份页同交互：封禁带原因+处置方式弹窗，
 * 解封二次确认）；成功后行内「已封禁」标签即时更新。
 * 触控目标 ≥36px（.quick-ban-btn）。
 */
const quickBanOpen = ref(false);
const quickBanIp = ref('');
const quickBanReason = ref('');
const quickBanMethod = ref<'drop' | 'status403'>('drop');
const quickBusy = ref(false);

function onQuickBanClick(ip: string): void {
  if (!ip) return;
  if (bannedSet.value.has(ip)) {
    void quickUnban(ip);
    return;
  }
  quickBanIp.value = ip;
  quickBanReason.value = '';
  quickBanMethod.value = 'drop';
  quickBanOpen.value = true;
}

async function quickUnban(ip: string): Promise<void> {
  try {
    await ElMessageBox.confirm(t('traffic.unbanConfirm', { ip }), t('traffic.banIpTitle'), { type: 'warning' });
  } catch {
    return;
  }
  quickBusy.value = true;
  try {
    await unbanIp(ip);
    onBannedChange(ip, false);
    ElMessage.success(t('traffic.unbanDone'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    quickBusy.value = false;
  }
}

async function confirmQuickBan(): Promise<void> {
  const ip = quickBanIp.value;
  if (!ip) return;
  quickBusy.value = true;
  try {
    await banIp(ip, quickBanReason.value.trim() || t('traffic.banReason'), quickBanMethod.value);
    onBannedChange(ip, true);
    quickBanOpen.value = false;
    ElMessage.success(t('traffic.banDone', { ip }));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    quickBusy.value = false;
  }
}

function isIpBanned(ip: string | null): boolean {
  return Boolean(ip) && bannedSet.value.has(ip as string);
}

const drawerOpen = ref(false);
const current = ref<TrafficRow | null>(null);

/* ---------------------- F10.9 / F10.19 / F10.20 ---------------------- */
/** 命中规则筛选下拉（最小投影，避免整包拉规则） */
const ruleOptions = ref<Array<{ id: string; name: string }>>([]);
async function loadRuleOptions(): Promise<void> {
  try {
    const data = await gql<{ rules: Array<{ id: string; name: string }> }>(
      `query { rules { id name } }`,
    );
    ruleOptions.value = [...data.rules].sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    ruleOptions.value = [];
  }
}

/** F10.20：服务端推导的身份匹配口径提示（deviceId / deviceId+ip / userName） */
const matchMode = ref<string | null>(null);
const matchModeVisible = computed(() => {
  if (!matchMode.value) return false;
  return Boolean(condValue('deviceId').trim() || condValue('userName').trim() || filters.userNames.length > 0);
});

/** 行内设备号 chip：解析 deviceIds JSON（老记录无此字段） */
function deviceChips(row: TrafficRow): string[] {
  if (!row.deviceIds) return [];
  try {
    const arr = JSON.parse(row.deviceIds) as unknown;
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 2) : [];
  } catch {
    return [];
  }
}

function applyDeviceChip(id: string): void {
  setCond('deviceId', id);
  void load(true);
}

/** F12.1/F12.2：用户列渲染过滤（存量加密串长串不展示）+ 超长截断 */
function displayUserName(row: TrafficRow): string {
  return truncateIdentity(row.userName);
}

const isMobile = useIsMobile();

const newCount = computed(() => Math.max(0, serverTotal.value - knownTotal.value));

/**
 * F9.4：状态码输入支持 5xx / 2xx / 500-599。
 * 与后端 parseStatusPattern 同口径；非法输入一律忽略，不打断列表查询。
 */
function applyStatusInput(filter: TrafficFilter, raw: string): void {
  const text = raw.trim();
  if (!text) return;
  if (/^\d{3}$/.test(text)) {
    filter.status = Number(text);
    return;
  }
  if (/^\dxx$/i.test(text) || /^\d{3}-\d{3}$/.test(text)) {
    filter.statusPattern = text.toUpperCase().replace('XX', 'xx');
  }
}

/** 增改一条条件（同字段覆盖），供胶囊编辑与行内 chip 复用 */
function setCond(field: FilterField, value: string): void {
  filters.conds = [...filters.conds.filter((c) => c.field !== field), { field, value }];
}

function buildFilter(limit: number, offset: number): TrafficFilter {
  const filter: TrafficFilter = { limit, offset };
  // 搜索框：默认按路径匹配（用户只敲关键字即可，不必先加筛选器）
  const kw = filters.keyword.trim();
  if (kw) filter.path = kw;
  // 胶囊条件逐个落成后端字段
  const pathCond = condValue('path').trim();
  if (pathCond) filter.path = pathCond;
  const names = condValues('userName').filter(Boolean);
  if (names.length > 0) filter.userNames = names;
  else if (filters.userNames.length > 0) filter.userNames = [...filters.userNames];
  if (filters.deviceKeys.length > 0) filter.deviceKeys = [...filters.deviceKeys];
  const devId = condValue('deviceId').trim();
  if (devId) filter.deviceId = devId;
  const ruleId = condValue('hitRuleId').trim();
  if (ruleId) filter.hitRuleId = ruleId;
  const method = condValue('method');
  if (method) filter.method = method;
  const kind = condValue('kind');
  if (kind) filter.kind = kind;
  const idCond = condValue('id').trim();
  if (idCond) filter.id = idCond;
  const ipCond = condValue('clientIp').trim();
  if (ipCond) filter.clientIp = ipCond;
  const siteCond = condValue('siteName').trim();
  if (siteCond) filter.siteName = siteCond;
  applyStatusInput(filter, condValue('status'));
  // v0.11.7：默认显示所有流量（含被封禁/拦截的 999 记录），不再默认隐藏
  const banned = condValue('banned');
  filter.banned = banned === 'only' || banned === 'all' || banned === 'hide' ? banned : 'all';
  // 时间范围：预设按当前时间推算；custom 用弹窗里手填的起止时间
  if (rangeKey.value === 'custom') {
    const from = customFrom.value ? new Date(customFrom.value) : null;
    const to = customTo.value ? new Date(customTo.value) : null;
    if (from && Number.isFinite(from.getTime())) filter.from = from.toISOString();
    if (to && Number.isFinite(to.getTime())) filter.to = to.toISOString();
  } else {
    const hours = RANGE_HOURS[rangeKey.value] ?? 0;
    if (hours > 0) filter.from = new Date(Date.now() - hours * 3600_000).toISOString();
  }
  return filter;
}

/** 拉列表：reset = true 时从头拉，否则追加下一页 */
async function load(reset = true): Promise<void> {
  if (reset) loading.value = true;
  else loadingMore.value = true;
  try {
    const offset = reset ? 0 : rows.value.length;
    const data = await fetchTrafficPage(buildFilter(PAGE_SIZE, offset), showCrawlerScore.value);
    rows.value = reset ? data.items : [...rows.value, ...data.items];
    knownTotal.value = data.total;
    serverTotal.value = data.total;
    hasMore.value = data.hasMore;
    matchMode.value = data.matchMode ?? null;
    errorMsg.value = '';
    lastUpdated.value = new Date();
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
}

/** 轻量探测：只查总数，避免整页轮询把列表刷掉 */
async function probe(): Promise<void> {
  if (loading.value || loadingMore.value) return;
  if (document.visibilityState === 'hidden') return;
  try {
    const data = await fetchTrafficPage(buildFilter(1, 0), false);
    serverTotal.value = data.total;
  } catch {
    /* 探测失败静默：不打扰用户，下个周期再试 */
  }
}

function resetFilters(): void {
  filters.keyword = '';
  filters.conds = [];
  filters.userNames = [];
  filters.deviceKeys = [];
  // v0.11.7：重置回到「全部流量」，不做任何隐藏
  rangeKey.value = 'all';
  customFrom.value = '';
  customTo.value = '';
  void load(true);
}

/** 爬虫分数列是展示偏好，切换立即重查（列表默认不请求 @ResolveField）。 */
function toggleCrawlerScore(): void {
  void load(true);
}

/* ---------------------- 桌面表格列定义（Naive UI DataTable） ---------------------- */
const columns = computed<DataTableColumns<TrafficRow>>(() => {
  const list: DataTableColumns<TrafficRow> = [
    {
      title: t('traffic.time'),
      key: 'ts',
      minWidth: 112,
      render: (row) => h('span', { class: 'mono', title: formatTime(row.ts) }, clock(row.ts)),
    },
    {
      title: t('traffic.trafficId'),
      key: 'id',
      minWidth: 86,
      ellipsis: { tooltip: true },
      render: (row) =>
        h(
          'button',
          {
            class: 'tid-cell mono',
            type: 'button',
            title: `${t('traffic.copyId')}：${row.id}`,
            onClick: (e: MouseEvent) => {
              e.stopPropagation();
              void copyTrafficId(row.id);
            },
          },
          shortId(row.id),
        ),
    },
    {
      title: t('traffic.method'),
      key: 'method',
      minWidth: 62,
      render: (row) => h('span', { class: 'pill pill--mono' }, row.method),
    },
    {
      title: t('traffic.user'),
      key: 'userName',
      minWidth: 78,
      render: (row) =>
        h('div', { class: 'user-cell' }, [
          h(
            'span',
            { class: displayUserName(row) ? '' : 'muted' },
            displayUserName(row) || t('common.none'),
          ),
          ...deviceChips(row).map((id) =>
            h(
              'button',
              {
                key: id,
                class: 'devid-chip mono',
                type: 'button',
                title: t('traffic.filterDeviceId'),
                onClick: (e: MouseEvent) => {
                  e.stopPropagation();
                  applyDeviceChip(id);
                },
              },
              id,
            ),
          ),
        ]),
    },
    {
      title: t('traffic.site'),
      key: 'siteName',
      minWidth: 96,
      ellipsis: { tooltip: true },
      render: (row) => h('span', { class: `site-cell${row.siteName ? '' : ' muted'}` }, row.siteName || t('traffic.defaultSite')),
    },
    {
      title: t('traffic.clientIp'),
      key: 'clientIp',
      minWidth: 128,
      render: (row) =>
        h('div', { class: 'ip-cell' }, [
          h('span', { class: 'mono', title: row.clientIp || t('common.none') }, row.clientIp || t('common.none')),
          showLanTag(row) ? h('span', { class: 'lan-tag', title: t('traffic.privateIpHint') }, t('traffic.privateIp')) : null,
          row.clientIp && bannedSet.value.has(row.clientIp)
            ? h('span', { class: 'banned-tag' }, t('traffic.bannedTag'))
            : null,
          row.clientIp
            ? h(
                NButton,
                {
                  text: true,
                  size: 'small',
                  class: 'quick-ban-btn',
                  type: isIpBanned(row.clientIp) ? 'warning' : 'error',
                  disabled: quickBusy.value,
                  onClick: (e: MouseEvent) => {
                    e.stopPropagation();
                    onQuickBanClick(row.clientIp as string);
                  },
                },
                { default: () => (isIpBanned(row.clientIp) ? t('traffic.unbanIp') : t('traffic.banIp')) },
              )
            : null,
          row.clientIpGeo ? h('span', { class: 'geo muted' }, row.clientIpGeo) : null,
        ]),
    },
    {
      title: t('traffic.path'),
      key: 'path',
      minWidth: 240,
      ellipsis: { tooltip: true },
      render: (row) => h('span', { class: 'mono path-cell', title: requestUrlText(row) }, requestUrlText(row)),
    },
    {
      title: t('traffic.status'),
      key: 'status',
      minWidth: 60,
      render: (row) =>
        h('div', { class: 'status-cell' }, [
          h('span', { class: `pill ${statusClass(row.status)}` }, statusText(row.status, t('common.accessDenied'))),
          blockReasonOf(row)
            ? h(
                'span',
                { class: 'block-tag', title: blockSummary(blockReasonOf(row)!) },
                blockSourceLabel(blockReasonOf(row)!.source),
              )
            : null,
        ]),
    },
  ];

  if (showCrawlerScore.value) {
    list.push({
      title: t('crawler.scoreLabel'),
      key: 'crawlerScore',
      minWidth: 80,
      render: (row) =>
        typeof row.crawlerScore !== 'number'
          ? h('span', { class: 'muted' }, t('common.none'))
          : h(
              'span',
              { class: `crawler-cell crawler-cell--${row.crawlerLabel || 'low'}` },
              `${row.crawlerScore} · ${t(`crawler.label.${row.crawlerLabel || 'low'}`)}`,
            ),
    });
  }

  list.push(
    {
      title: t('traffic.duration'),
      key: 'durationMs',
      minWidth: 60,
      render: (row) => h('span', { class: `mono ${durationClass(row.durationMs)}` }, formatMs(row.durationMs)),
    },
    {
      title: t('traffic.size'),
      key: 'respSize',
      minWidth: 60,
      render: (row) => h('span', { class: 'mono muted' }, sizeText(row.respSize)),
    },
    {
      title: t('traffic.filterKind'),
      key: 'kind',
      minWidth: 60,
      render: (row) => h('span', { class: 'pill' }, kindLabel(row.kind)),
    },
    {
      title: t('traffic.rule'),
      key: 'rule',
      minWidth: 118,
      render: (row) => {
        if (!row.matchedRules && !row.matchedRuleId) return h('span', { class: 'muted' }, '—');
        if (!row.matchedRules) return h('span', { class: 'pill pill--warn' }, t('trace.legacyShort'));
        const sum = ruleSummary(row);
        return h('span', { class: `rule-cell${sum.applied === 0 ? ' rule-cell--none' : ''}` }, [
          h('span', { class: 'rule-count mono' }, `${sum.applied}/${sum.total}`),
          h('span', { class: 'rule-text' }, sum.label),
        ]);
      },
    },
    {
      title: t('common.actions'),
      key: 'actions',
      minWidth: 66,
      align: 'right',
      render: (row) =>
        h(
          NButton,
          {
            text: true,
            type: 'primary',
            size: 'small',
            onClick: (e: MouseEvent) => {
              e.stopPropagation();
              open(row);
            },
          },
          { default: () => t('common.detail') },
        ),
    },
  );

  return list;
});

function onRowProps(row: TrafficRow): Record<string, unknown> {
  return { style: 'cursor: pointer', onClick: () => open(row) };
}

function open(row: TrafficRow): void {
  current.value = row;
  drawerOpen.value = true;
}

/* ------------------------------- 下拉刷新 ------------------------------- */
const pullDist = ref(0);
let tracking = false;
let startY = 0;

function onTouchStart(e: TouchEvent): void {
  if (window.scrollY > 0 || loading.value) {
    tracking = false;
    return;
  }
  tracking = true;
  startY = e.touches[0].clientY;
  pullDist.value = 0;
}

function onTouchMove(e: TouchEvent): void {
  if (!tracking) return;
  const dy = e.touches[0].clientY - startY;
  if (dy <= 0) {
    pullDist.value = 0;
    return;
  }
  // 阻尼：手指移动 1px，指示器只下移 0.45px
  pullDist.value = Math.min(dy * 0.45, 90);
  if (pullDist.value > 6 && e.cancelable) e.preventDefault();
}

async function onTouchEnd(): Promise<void> {
  if (!tracking) return;
  tracking = false;
  const trigger = pullDist.value >= 64;
  pullDist.value = 0;
  if (trigger) await load(true);
}

/* ------------------------------- 展示辅助 ------------------------------- */
/** 归属地文本是否已表明「内网」（后端 ip-geo 对私网直接返回「内网」） */
function geoIsLan(geo: string | null | undefined): boolean {
  const text = String(geo ?? '').trim().toLowerCase();
  if (!text) return false;
  return text.includes('内网') || text === 'lan' || text.startsWith('private');
}

/** 是否需要在 IP 旁补「内网」标签：私网来源且归属地文本没说过 */
function showLanTag(row: TrafficRow): boolean {
  return isPrivateIpText(row.clientIp) && !geoIsLan(row.clientIpGeo);
}

function statusClass(s: number): string {
  if (s === 999) return 'pill--warn';
  if (s >= 500) return 'pill--bad';
  if (s >= 400) return 'pill--warn';
  return 'pill--ok';
}

function durationClass(ms: number): string {
  if (ms > 1000) return 'dur--bad';
  if (ms > 300) return 'dur--warn';
  return 'dur--ok';
}

function kindLabel(kind: string | null): string {
  if (kind === 'auth') return t('traffic.kind.auth');
  if (kind === 'log') return t('traffic.kind.log');
  if (kind === 'api') return t('traffic.kind.api');
  return '—';
}

/**
 * 列表里的规则摘要。
 * 显示「执行数/匹配数」+ 实际执行那条的名字，
 * 而不是笼统的「已匹配」——通配 WAF 规则会恒命中地址但多数请求上并不执行。
 */
const ruleSummaryCache = new Map<string, { applied: number; total: number; label: string }>();

function ruleSummary(row: TrafficRow): { applied: number; total: number; label: string } {
  const key = row.id;
  const cached = ruleSummaryCache.get(key);
  if (cached) return cached;

  const entries = parseRuleTrace(row.matchedRules);
  let result: { applied: number; total: number; label: string };
  if (entries.length === 0) {
    // 老记录或没有轨迹：只如实显示名字，不编造执行状态
    result = { applied: 0, total: 0, label: row.matchedRuleName || '' };
  } else {
    const applied = entries.filter((e) => e.status === 'applied');
    result = {
      applied: applied.length,
      total: entries.length,
      label: applied.length > 0 ? applied.map((e) => e.name).join(' + ') : t('trace.matchedOnly'),
    };
  }
  // 缓存上限：列表最多几百行，超过就整体清空，避免长会话内存增长
  if (ruleSummaryCache.size > 2000) ruleSummaryCache.clear();
  ruleSummaryCache.set(key, result);
  return result;
}

/**
 * v2.0.0-a11：时间列补上日期（原仅 HH:mm:ss，跨天数据无法分辨）。
 * 统一走 formatCompactTime（MM-DD HH:mm:ss），完整时间仍由调用方放 title。
 */
function clock(iso: string): string {
  return formatCompactTime(iso);
}

/** ISO → datetime-local 文本（本地时区，秒级精度足够） */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 流量 ID 短展示：保留首尾各 6 位，中间省略（完整值在 title / 详情里） */
function shortId(id: string): string {
  const text = String(id ?? '');
  return text.length <= 14 ? text : `${text.slice(0, 6)}…${text.slice(-6)}`;
}

async function copyTrafficId(id: string): Promise<void> {
  try {
    await copyText(id);
    ElMessage.success(t('traffic.idCopied'));
  } catch {
    ElMessage.error(t('common.failed'));
  }
}

const totalLabel = computed(() => t('traffic.count', { n: knownTotal.value }));

/* ------------------------------- 滑动加载 ------------------------------- */
const sentinel = ref<HTMLElement | null>(null);
let io: IntersectionObserver | null = null;

function observeSentinel(): void {
  io?.disconnect();
  if (!sentinel.value) return;
  io = new IntersectionObserver(
    (entries) => {
      if (!entries[0]?.isIntersecting) return;
      if (hasMore.value && !loadingMore.value && !loading.value) void load(false);
    },
    { rootMargin: '240px 0px' },
  );
  io.observe(sentinel.value);
}

watch(sentinel, () => observeSentinel());

/* ------------------------------- 自动刷新 -------------------------------
 * 第5条：默认关闭的自动刷新开关。开启后按固定间隔整页重拉；
 * - 页面切到后台（visibilityState=hidden）暂停，回到前台补一次；
 * - 正在加载 / 抽屉打开 / 正在下拉时不打断，跳过本轮；
 * - 开关状态持久化到 localStorage，下次进入沿用用户选择。
 */
const AUTO_REFRESH_KEY = 'rpplus.traffic.autoRefresh';
const AUTO_REFRESH_MS = 5000;
const autoRefresh = ref(false);
let autoTimer: number | undefined;

function applyAutoRefresh(): void {
  window.clearInterval(autoTimer);
  autoTimer = undefined;
  if (!autoRefresh.value) return;
  autoTimer = window.setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (loading.value || loadingMore.value || drawerOpen.value || tracking) return;
    void load(true);
  }, AUTO_REFRESH_MS);
}

function toggleAutoRefresh(): void {
  autoRefresh.value = !autoRefresh.value;
  try {
    localStorage.setItem(AUTO_REFRESH_KEY, autoRefresh.value ? '1' : '0');
  } catch {
    /* localStorage 不可用时仍可在本次会话内生效 */
  }
  applyAutoRefresh();
}

function onVisibilityChange(): void {
  // 回到前台且自动刷新开启：立即补一次，避免长时间后台后列表停在旧数据
  if (document.visibilityState === 'visible' && autoRefresh.value && !drawerOpen.value) void load(true);
}

let timer: number | undefined;
onMounted(async () => {
  // 概览页 Top 路径点击跳转：?path=xxx 预置到搜索框（搜索框默认就是路径语义）
  const qp = route.query.path;
  if (typeof qp === 'string' && qp.trim()) filters.keyword = qp.trim();
  // F3.1：从用户页「查看流量」跳转时用 ?userName= 预置筛选
  const qu = route.query.userName;
  if (typeof qu === 'string' && qu.trim()) setCond('userName', qu.trim());
  // F9.1：会话页多选跳转，支持多用户与多设备（逗号分隔），筛选条件在横幅中可见可清除
  const qus = route.query.userNames;
  if (typeof qus === 'string' && qus.trim()) {
    filters.userNames = qus.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const qd = route.query.deviceKeys;
  if (typeof qd === 'string' && qd.trim()) {
    filters.deviceKeys = qd.split(',').map((s) => s.trim()).filter(Boolean);
  }
  // F10.9：deviceId 直达筛选
  const qdi = route.query.deviceId;
  if (typeof qdi === 'string' && qdi.trim()) setCond('deviceId', qdi.trim());
  // v0.11.7：统计/概览页点击跳转带来的筛选（状态码 / 时间段 / 方法 / 流量 ID / IP / 站点）
  for (const field of ['status', 'method', 'id', 'clientIp', 'siteName', 'kind', 'hitRuleId'] as const) {
    const q = route.query[field];
    if (typeof q === 'string' && q.trim()) setCond(field, q.trim());
  }
  const qfrom = route.query.from;
  const qto = route.query.to;
  if (typeof qfrom === 'string' || typeof qto === 'string') {
    rangeKey.value = 'custom';
    customFrom.value = typeof qfrom === 'string' ? toLocalInput(qfrom) : '';
    customTo.value = typeof qto === 'string' ? toLocalInput(qto) : '';
  } else {
    const qr = route.query.range;
    if (typeof qr === 'string' && qr in RANGE_HOURS) rangeKey.value = qr as RangeKey;
  }
  void loadRuleOptions();
  void loadBanState();
  await load(true);
  observeSentinel();
  timer = window.setInterval(() => void probe(), 10000);
  // 自动刷新：读取上次选择（默认关闭），前台可见时启动
  try {
    autoRefresh.value = localStorage.getItem(AUTO_REFRESH_KEY) === '1';
  } catch {
    autoRefresh.value = false;
  }
  applyAutoRefresh();
  document.addEventListener('visibilitychange', onVisibilityChange);
});
onUnmounted(() => {
  window.clearInterval(timer);
  window.clearInterval(autoTimer);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  io?.disconnect();
});
</script>

<template>
  <div @touchstart="onTouchStart" @touchmove="onTouchMove" @touchend="onTouchEnd">
    <PageHeader :title="t('traffic.title')">
      <template #actions>
        <span v-if="lastUpdated" class="mono muted only-desktop">{{ clock(lastUpdated.toISOString()) }}</span>
        <span class="pill">{{ totalLabel }}</span>
        <button
          class="btn auto-refresh-btn"
          :class="{ on: autoRefresh }"
          type="button"
          :title="t('traffic.autoRefreshHint')"
          :aria-pressed="autoRefresh"
          @click="toggleAutoRefresh"
        >
          <LucideIcon name="refresh-cw" :size="14" />
          {{ autoRefresh ? t('traffic.autoRefreshOn') : t('traffic.autoRefreshOff') }}
        </button>
        <button class="btn" :disabled="loading" @click="load(true)">
          <LucideIcon name="refresh-cw" :size="14" :class="{ spin: loading }" />
          {{ loading ? t('traffic.refreshing') : t('traffic.refresh') }}
        </button>
      </template>
    </PageHeader>

    <!-- 新流量横幅：只在探测到更多记录时出现，刷新后消失 -->
    <div v-if="newCount > 0" class="new-banner">
      <span>{{ t('traffic.newRequests', { n: newCount }) }}</span>
      <span class="grow"></span>
      <button class="btn btn--sm banner-btn" :disabled="loading" @click="load(true)">
        {{ t('traffic.refreshNow') }}
      </button>
    </div>

    <!-- 会话页批量跳转带入的筛选条件：可见、可一键清除 -->
    <div v-if="hasBatchFilter" class="batch-filter-banner">
      <span class="label">{{ t('traffic.batchFilter') }}</span>
      <span v-for="name in filters.userNames" :key="`u-${name}`" class="pill pill--accent">{{ name }}</span>
      <span v-for="key in filters.deviceKeys" :key="`d-${key}`" class="pill mono">{{ key }}</span>
      <span class="grow"></span>
      <button class="btn btn--sm" @click="resetFilters(); load(true)">{{ t('ruleFilter.clear') }}</button>
    </div>

    <!-- F10.20：身份匹配口径提示条（仅 deviceId/user 筛选激活时出现） -->
    <div v-if="matchModeVisible" class="match-mode-bar">
      <span class="label">{{ t('traffic.matchMode') }}</span>
      <span class="pill pill--accent mono">{{ matchMode }}</span>
      <span class="muted">{{ t('traffic.matchModeHint') }}</span>
    </div>

    <!-- 筛选（v0.10.1 简化：搜索框 + 添加筛选器 + 查询，条件以胶囊展示；桌面手机同一组件） -->
    <TrafficFilterBar
      v-model:keyword="filters.keyword"
      v-model:conds="filters.conds"
      v-model:range="rangeKey"
      v-model:custom-from="customFrom"
      v-model:custom-to="customTo"
      :user-options="userOptions"
      :loading-users="loadingUsers"
      :rule-options="ruleOptions"
      :total="serverTotal"
      @search="load(true)"
      @reset="resetFilters"
      @search-users="searchUsers"
    />

    <!-- 下拉刷新指示器（仅移动端） -->
    <div
      v-if="isMobile && (pullDist > 0 || loading)"
      class="pull"
      :style="{ height: `${Math.max(pullDist, loading ? 34 : 0)}px` }"
    >
      <span class="pull-text">
        {{ loading ? t('traffic.refreshing') : pullDist >= 64 ? t('traffic.release') : t('traffic.pull') }}
      </span>
    </div>

    <div v-if="errorMsg" class="card card--tight err">{{ errorMsg }}</div>

    <!-- 桌面：普通表格 -->
    <div v-if="!isMobile" class="card table-card traffic-table">
      <NDataTable
        :columns="columns"
        :data="rows"
        :row-key="(row: TrafficRow) => row.id"
        :row-props="onRowProps"
        :loading="loading"
        :bordered="false"
        :single-line="false"
        size="small"
        :scroll-x="1400"
      >
        <template #empty>
          <div class="empty">{{ t('traffic.empty') }}</div>
        </template>
      </NDataTable>
    </div>

    <!-- 移动：卡片列表 -->
    <div v-else class="cards">
      <div v-if="rows.length === 0 && !loading" class="card card--tight empty">{{ t('traffic.empty') }}</div>
      <div v-for="row in rows" :key="row.id" class="t-card" @click="open(row)">
        <div class="t-line1">
          <span class="pill pill--mono">{{ row.method }}</span>
          <span class="mono t-path ellipsis" :title="requestUrlText(row)">{{ requestUrlText(row) }}</span>
          <!-- 第6条：999 是内部落库约定码，移动端也不能露裸数字（桌面表格早已走 statusText） -->
          <span class="pill" :class="statusClass(row.status)">{{ statusText(row.status, t('common.accessDenied')) }}</span>
          <span
            v-if="blockReasonOf(row)"
            class="block-tag"
            :title="blockSummary(blockReasonOf(row))"
          >{{ blockSourceLabel(blockReasonOf(row)!.source) }}</span>
          <span v-if="showCrawlerScore && typeof row.crawlerScore === 'number'" class="crawler-cell" :class="`crawler-cell--${row.crawlerLabel || 'low'}`">
            {{ row.crawlerScore }} · {{ t(`crawler.label.${row.crawlerLabel || 'low'}`) }}
          </span>
        </div>
        <div class="t-line2">
          <span class="mono ellipsis t-who">
            {{ row.userName || t('common.none') }} · {{ row.siteName || t('traffic.defaultSite') }} ·
            {{ row.clientIp || t('common.none') }}
          </span>
          <span
            v-if="showLanTag(row)"
            class="lan-tag"
            :title="t('traffic.privateIpHint')"
          >{{ t('traffic.privateIp') }}</span>
          <span v-if="row.clientIp && bannedSet.has(row.clientIp)" class="banned-tag">{{ t('traffic.bannedTag') }}</span>
          <!-- F10.18：移动端行内快捷封禁，触达面积 ≥36px -->
          <button
            v-if="row.clientIp"
            class="quick-ban-btn"
            type="button"
            :class="{ banned: isIpBanned(row.clientIp) }"
            :aria-label="isIpBanned(row.clientIp) ? t('traffic.unbanIp') : t('traffic.banIp')"
            :title="isIpBanned(row.clientIp) ? t('traffic.unbanIp') : t('traffic.banIp')"
            @click.stop="onQuickBanClick(row.clientIp)"
          >
            {{ isIpBanned(row.clientIp) ? t('traffic.unbanIp') : t('traffic.banIp') }}
          </button>
          <span class="t-metrics">
            <span class="mono" :class="durationClass(row.durationMs)">{{ formatMs(row.durationMs) }}</span>
            <span class="mono muted">{{ sizeText(row.respSize) }}</span>
            <span class="mono muted t-clock">{{ clock(row.ts) }}</span>
          </span>
        </div>
        <div v-if="row.clientIpGeo" class="t-geo muted mono">{{ row.clientIpGeo }}</div>
        <!-- v0.11.7：移动端也给出流量 ID 与拦截原因摘要 -->
        <div class="t-meta">
          <button class="tid-cell mono" type="button" :title="`${t('traffic.copyId')}：${row.id}`" @click.stop="copyTrafficId(row.id)">
            {{ t('traffic.trafficId') }} {{ shortId(row.id) }}
          </button>
          <span v-if="blockReasonOf(row)" class="block-summary ellipsis">{{ blockSummary(blockReasonOf(row)) }}</span>
        </div>
        <!-- 移动端设备号 chip：点击即按该设备号筛选 -->
        <div v-if="deviceChips(row).length" class="t-devices">
          <button
            v-for="id in deviceChips(row)"
            :key="id"
            class="devid-chip mono"
            type="button"
            @click.stop="applyDeviceChip(id)"
          >{{ id }}</button>
        </div>
        <!-- 移动端也给出规则摘要：只在详情里才看得到「执行了几条」不够 -->
        <div v-if="row.matchedRules" class="t-rule">
          <span class="rule-count mono">{{ ruleSummary(row).applied }}/{{ ruleSummary(row).total }}</span>
          <span class="rule-text ellipsis">{{ ruleSummary(row).label }}</span>
        </div>
      </div>
    </div>

    <div ref="sentinel" class="load-more">
      <span v-if="loadingMore" class="mono muted">{{ t('common.loading') }}</span>
      <span v-else-if="hasMore" class="mono muted">{{ t('traffic.scrollMore') }}</span>
      <span v-else-if="rows.length > 0" class="mono muted">{{ t('traffic.noMore') }}</span>
    </div>

    <TrafficDrawer v-model="drawerOpen" :row="current" :banned="current?.clientIp ? bannedSet.has(current.clientIp) : false" @select="open" @banned-change="onBannedChange" />

    <!-- F10.18：快捷封禁弹窗（原因 + 处置方式，交互对齐 IP 身份页） -->
    <NModal
      :show="quickBanOpen"
      preset="card"
      :title="t('traffic.banIpTitle')"
      :style="{ width: 'min(360px, 92vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="quickBanOpen = $event"
    >
      <p class="mono quick-ban-ip">{{ quickBanIp }}</p>
      <NInput v-model:value="quickBanReason" :placeholder="t('ipIdentity.banReasonPlaceholder')" clearable />
      <NRadioGroup v-model:value="quickBanMethod" class="quick-ban-method">
        <NRadio value="drop">{{ t('traffic.banMethodDrop') }}</NRadio>
        <NRadio value="status403">{{ t('traffic.banMethod403') }}</NRadio>
      </NRadioGroup>
      <template #footer>
        <NButton @click="quickBanOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="error" :loading="quickBusy" @click="confirmQuickBan">{{ t('traffic.banIp') }}</NButton>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.site-cell {
  display: inline-block;
  max-width: 118px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: middle;
}
.f-path {
  width: 220px;
}
.f-devid {
  width: 150px;
}
.f-hitrule {
  width: 160px;
}
.devid-chip {
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--field);
  color: var(--muted);
  font-family: var(--mono);
  font-size: var(--text-2xs);
  padding: 1px var(--sp-2);
  margin-left: 5px;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  vertical-align: middle;
}
.devid-chip:hover {
  color: var(--accent);
  border-color: var(--accent-24);
}
.match-mode-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--accent-24);
  border-radius: var(--ctl-radius);
  background: var(--accent-8);
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.match-mode-bar .label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--accent);
}
.t-devices {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  flex-wrap: wrap;
  margin-top: 4px;
}
.t-devices .devid-chip {
  margin-left: 0;
}
.f-user {
  width: 140px;
}
.f-method {
  width: 116px;
}
.f-kind {
  width: 116px;
}
.f-banned {
  width: 150px;
}
.f-status {
  width: 116px;
}
.f-fuzzy {
  width: 180px;
}
.f-fields-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  max-width: 100%;
}
.f-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 2px var(--sp-3);
}
.f-hint {
  font-size: var(--text-2xs);
}
.f-crawler {
  white-space: nowrap;
}
.crawler-cell {
  font-family: var(--mono);
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--ok);
  white-space: nowrap;
}
.crawler-cell--medium {
  color: var(--warn);
}
.crawler-cell--high {
  color: var(--bad);
}
.filters--mobile {
  flex-direction: column;
  gap: var(--sp-2);
  margin-top: 10px;
}
.filters-row {
  display: flex;
  gap: var(--sp-2);
}
.filters-row > * {
  flex: 1;
  min-width: 0;
}
.filter-toggle {
  width: 100%;
  justify-content: center;
}
.chev {
  font-size: var(--text-xs);
  transition: transform 0.18s ease;
}
.chev.open {
  transform: rotate(180deg);
}

.table-card {
  padding: var(--sp-3) var(--sp-4) var(--sp-3);
  /* RP++：桌面表格列宽已整体收紧到 ~1060px，常规 1280/1366 屏无需横向滚动。
     极窄窗口仍允许滚动，但不裁剪末列；overflow-y 保持 hidden 避免与列 tooltip 打架。 */
  overflow-x: auto;
  overflow-y: hidden;
}
/* RP++：紧凑行高 + 缩小单元格内边距，配合缩窄列宽做到「一屏看全」。 */
.traffic-table :deep(.n-data-table-td) {
  padding: var(--sp-1) var(--sp-2);
  line-height: 1.35;
}
.traffic-table :deep(.n-data-table-th) {
  padding: var(--sp-2);
}
.user-cell,
.ip-cell,
.status-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-1);
}
.path-cell {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink);
}
/* 规则列：「执行数/匹配数 + 名字」。
   0/N 用灰色，表示地址命中但没有一条真的执行——正是通配 WAF 规则的常见形态。 */
.rule-cell {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  min-width: 0;
}
.rule-count {
  flex: 0 0 auto;
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--ok);
  font-variant-numeric: tabular-nums;
}
.rule-cell--none .rule-count {
  color: var(--muted);
}
.rule-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.rule-cell--none .rule-text {
  color: var(--muted);
}

.cards {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.t-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
  cursor: pointer;
}
.t-card:active {
  /* 深色下按下时不能闪白：走交互态令牌 */
  background: var(--hover-bg);
}
.t-line1 {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
}
.t-path {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--ink);
}
.t-line2 {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-top: 7px;
  font-size: var(--text-xs);
  color: var(--ink-2);
  min-width: 0;
  overflow: hidden;
}
/* 第一段（用户·站点·IP）可收缩省略 */
.t-who {
  flex: 1 1 auto;
  min-width: 0;
}
/* 时长 / 大小 / 时间三块用独立间距，避免出现「67.6KB08:52:40」粘连 */
.t-metrics {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--sp-3);
  white-space: nowrap;
}
.t-clock {
  padding-left: 2px;
  border-left: 1px solid var(--line);
  padding-left: var(--sp-3);
}

.pull {
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  transition: height 0.18s ease;
}
.pull-text {
  font-size: var(--text-xs);
  color: var(--muted);
}
.auto-refresh-btn.on {
  color: var(--accent);
  border-color: var(--accent-24, var(--accent));
  background: var(--accent-8, transparent);
}
.spin {
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.err {
  margin-bottom: 12px;
  color: var(--bad);
  font-size: var(--text-sm);
}
.new-banner .banner-btn {
  background: var(--surface);
  border-color: var(--accent-24);
  color: var(--accent);
}
.load-more {
  display: flex;
  justify-content: center;
  padding: var(--sp-5) 0 var(--sp-2);
}
.dur--bad {
  color: var(--bad);
}
.dur--warn {
  color: var(--warn);
}
.dur--ok {
  color: var(--ink-2);
}
.geo {
  display: block;
  font-size: var(--text-2xs);
  margin-top: 2px;
}
/* v0.11.7：流量 ID 单元格（按钮形态，可点复制） */
.tid-cell {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  font-family: var(--mono);
  font-size: var(--text-2xs);
  color: var(--muted);
  cursor: pointer;
  text-align: left;
}
.tid-cell:hover {
  color: var(--accent);
}
/* v0.11.7：拦截原因徽标（999 / 403 行） */
.block-tag {
  display: inline-block;
  margin-left: 5px;
  font-size: var(--text-2xs);
  line-height: 1;
  padding: 2.5px var(--sp-2);
  border-radius: 999px;
  color: var(--bad);
  border: 1px solid currentColor;
  white-space: nowrap;
  vertical-align: middle;
}
.t-meta {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 4px;
  min-width: 0;
}
.block-summary {
  font-size: var(--text-2xs);
  color: var(--bad);
  min-width: 0;
}
/* 「已封禁」标签：列表行可见，状态由 bannedSet 驱动（抽屉操作后同步） */
.banned-tag {
  flex: none;
  display: inline-block;
  margin-left: 5px;
  font-size: var(--text-2xs);
  line-height: 1;
  padding: 2.5px var(--sp-2);
  border-radius: 999px;
  color: var(--warn);
  border: 1px solid currentColor;
  white-space: nowrap;
}
/* 内网来源标签：解释「为什么这里出现 10.x / 192.168.x / 127.0.0.1」 */
.lan-tag {
  flex: none;
  display: inline-block;
  margin-left: 5px;
  font-size: var(--text-2xs);
  line-height: 1;
  padding: 2.5px var(--sp-2);
  border-radius: 999px;
  color: var(--text-3);
  border: 1px solid var(--line);
  background: var(--surface-2);
  white-space: nowrap;
  cursor: help;
}
/* F10.18：行内快捷封禁按钮，移动端触达 ≥36px */
.quick-ban-btn {
  min-height: 28px;
  margin-left: 6px;
}
button.quick-ban-btn {
  appearance: none;
  border: 1px solid currentColor;
  border-radius: 999px;
  background: transparent;
  color: var(--bad);
  font-family: inherit;
  font-size: var(--text-2xs);
  font-weight: 600;
  padding: 0 var(--sp-3);
  min-height: 36px;
  cursor: pointer;
  flex: none;
  white-space: nowrap;
}
button.quick-ban-btn.banned {
  color: var(--warn);
}
.quick-ban-ip {
  margin: 0 0 10px;
  font-size: var(--text-sm);
  word-break: break-all;
}
.quick-ban-method {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-1);
  margin-top: 12px;
}
/* 移动卡片第三行：IP 归属地 */
.t-geo {
  font-size: var(--text-2xs);
  margin-top: 3px;
}
.t-rule {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  margin-top: 5px;
  padding-top: var(--sp-1);
  border-top: 1px dashed var(--line-soft);
  min-width: 0;
}
.batch-filter-banner {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--accent-24);
  border-radius: var(--ctl-radius);
  background: var(--accent-8);
}
.batch-filter-banner .label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--accent);
}
</style>
