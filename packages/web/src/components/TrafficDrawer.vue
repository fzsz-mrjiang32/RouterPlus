<script setup lang="ts">
import { computed, defineAsyncComponent, reactive, ref, watch } from 'vue';
import { NButton, NDrawer, NDrawerContent, NModal, NRadio, NRadioGroup } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from './LucideIcon.vue';
import { useRouter } from 'vue-router';
import {
  banIp,
  createTrafficInterceptRule,
  downloadRaw as fetchRawBlob,
  fetchTrafficDetail,
  fetchTrafficNear,
  copyText,
  retryDeviceLookup,
  unbanIp,
} from '../api';
import { t } from '../i18n';
import { useIsMobile } from '../composables/useMedia';
import { formatTime } from '../utils/time';
import { isPendingDeviceIdentity, safeIdentity, truncateIdentity } from '../utils/identity-display';
import { blockMethodLabel, blockReasonOf, blockSourceLabel } from '../utils/block-reason';
import {
  decodeSafely,
  formatPretty,
  geoText,
  hexDump,
  languageOf,
  parseHeaderPairs,
  prettyText,
  shortCt,
  sizeText,
  statusText,
  textHexDump,
} from '../utils/traffic-display';
import { requestUrlParts, requestUrlText } from '../utils/request-url';
import { hostOf, listenAddrOf } from '../utils/traffic-links';
import type { HeaderPair, TrafficRow } from '../types';

import ReplayPanel from './ReplayPanel.vue';
import CodeEditor from './CodeEditor.vue';
import HostRail from './HostRail.vue';
import WaterfallPanel from './WaterfallPanel.vue';
import RawBodyViewer from './RawBodyViewer.vue';
import OverviewPanel from './traffic/OverviewPanel.vue';
import CrawlerScoreBar from './traffic/CrawlerScoreBar.vue';
import HeaderBlock from './traffic/HeaderBlock.vue';
import MediaPreview from './traffic/MediaPreview.vue';
import HostHtmlDialog from './traffic/HostHtmlDialog.vue';

// Monaco 只读查看器只在对比弹窗里用到，详情主路径不加载
const CodeViewer = defineAsyncComponent(() => import('./CodeViewer.vue'));

const props = defineProps<{ modelValue: boolean; row: TrafficRow | null; banned?: boolean }>();
const emit = defineEmits<{
  'update:modelValue': [boolean];
  select: [TrafficRow];
  'banned-change': [string, boolean];
}>();

const isMobile = useIsMobile();
const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
});

/* ------------------------------ 抽屉基础状态 ------------------------------ */
const drawerBanned = ref(false);
watch(
  () => [props.row?.id, props.banned] as const,
  () => {
    drawerBanned.value = props.banned === true;
  },
  { immediate: true },
);

const replayOpen = ref(false);
const hostHtmlOpen = ref(false);
/** F10.4：当前选中主体（总览 / 客户端 / 源站），由 HostRail 切换 */
const activeTab = ref<'overview' | 'client' | 'origin'>('overview');
/** F10.28 原文查看弹窗 */
const rawOpen = ref(false);
/** 原文查看/下载侧向：req=请求体 resp=响应体（quickfix） */
const rawSide = ref<'req' | 'resp'>('resp');

function openRaw(key: BlockKey): void {
  rawSide.value = key === 'reqBody' ? 'req' : 'resp';
  rawOpen.value = true;
}

const router = useRouter();

/**
 * F10.5：「生成规则」改为跳规则页预填（替代原弹窗式 GenerateRuleDialog）。
 * 打包匹配侧信息为 prefill JSON，规则页 openCreate 后按字段回填。
 */
function jumpToRulesPrefill(): void {
  const row = props.row;
  if (!row) return;
  /**
   * v0.11.4：把响应状态码与响应体一并预填。
   * 过去只带匹配侧信息，用户点「生成规则」后还要手工去详情里复制响应体，
   * 而 mock 规则的核心就是「原样返回这个响应」——不填等于规则不可用。
   * 二进制体不做预填（base64 塞进 URL 既超长又无意义）。
   */
  const body = row.bodyIsBinary ? '' : prettyText(row.respBody);
  // URL query 有长度上限：超过 60KB 就只预填匹配侧，避免整页跳转失败
  const withBody = body.length > 0 && body.length <= 60_000;
  const url = requestUrlParts(row);
  const payload: Record<string, unknown> = {
    name: `${row.method} ${url.base}`.slice(0, 120),
    matchMethod: row.kind === 'auth' ? '*' : row.method,
    // matchPath 保持裸路径——规则引擎按 normalizePath 匹配，填完整 URL 会失配。
    // 第3条：完整 URL（含 host/query）写入 name/note 供检索，索引主体即 url.base。
    matchPath: `/${String(row.path ?? '').replace(/^\/+/, '')}`,
    note: `由流量详情预填（${formatTime(row.ts)} · ${row.clientIp || '-'} · ${url.absolute}）`.slice(0, 500),
    // 有响应体时直接落到 mock 动作，用户保存即可用
    ...(withBody ? { action: 'mock', mockStatus: row.status > 0 ? row.status : 200, mockBody: body } : {}),
  };
  void router.push({ path: '/rules', query: { prefill: JSON.stringify(payload) } });
  visible.value = false;
}

type HopKey = 'client' | 'origin';
type BlockKey = 'reqHeaders' | 'reqBody' | 'respHeaders' | 'respBody';

const hasUpstream = computed(() => Boolean(props.row?.upstreamUrl));
const hopTabs = computed<HopKey[]>(() => (hasUpstream.value ? ['client', 'origin'] : ['client']));

const BLOCK_DEFS: ReadonlyArray<{ key: BlockKey; titleKey: string }> = [
  { key: 'reqHeaders', titleKey: 'detail.headers' },
  { key: 'reqBody', titleKey: 'detail.body' },
  { key: 'respHeaders', titleKey: 'detail.respHeaders' },
  { key: 'respBody', titleKey: 'detail.respBody' },
];

function emptyFlags(): Record<BlockKey, boolean> {
  return { reqHeaders: false, reqBody: false, respHeaders: false, respBody: false };
}

function emptyText(): Record<BlockKey, string> {
  return { reqHeaders: '', reqBody: '', respHeaders: '', respBody: '' };
}

/** 折叠状态与草稿按「链路 × 块」保存，切 Tab 不会丢；切记录才清空。 */
const blockOpen = reactive<Record<HopKey, Record<BlockKey, boolean>>>({
  client: emptyFlags(),
  origin: emptyFlags(),
});
const drafts = reactive<Record<HopKey, Record<BlockKey, string>>>({
  client: emptyText(),
  origin: emptyText(),
});
const unlockedKeys = reactive<Record<HopKey, string[]>>({ client: [], origin: [] });
/** v2.0.0-a3：体查看模式（text/hex），按链路×块保存 */
const bodyViewMode = reactive<Record<HopKey, Record<'reqBody' | 'respBody', 'text' | 'hex'>>>({
  client: { reqBody: 'text', respBody: 'text' },
  origin: { reqBody: 'text', respBody: 'text' },
});

/**
 * v2.0.0-a5：详情加载状态。
 * 列表行只含精简字段（无头/体），抽屉此前完全依赖异步 loadDetail 成功后 fillDrafts 才能显示四块；
 * 若 detail 慢/失败或快速切行导致竞态，drafts 一直空 → 四块"全部消失"且无任何提示。
 * 这里加：已加载详情缓存（秒开/避免竞态回退）、加载中/失败标记（UI 明示，不再静默空白）。
 */
const detailCache = new Map<string, TrafficRow>();
const detailLoading = ref(false);
const detailFailed = ref(false);
let detailSeq = 0;

/** v2.0.0-a3：按当前查看模式返回体的展示文本 */
function bodyDisplay(hop: HopKey, key: 'reqBody' | 'respBody'): string {
  const raw = drafts[hop][key] ?? '';
  if (!raw) return '';
  const mode = bodyViewMode[hop][key];
  if (mode === 'text') return raw;
  // 源站侧二进制体草稿已是 hex dump，再转 hex 会双重编码——检测并跳过
  if (/^[0-9a-f]{8}  /.test(raw)) return raw;
  return textHexDump(raw);
}

function resetLocalState(): void {
  for (const hop of ['client', 'origin'] as const) {
    blockOpen[hop] = emptyFlags();
    drafts[hop] = emptyText();
    unlockedKeys[hop] = [];
    bodyViewMode[hop] = { reqBody: 'text', respBody: 'text' };
  }
  activeTab.value = 'overview';
  compareOpen.value = false;
  compareOther.value = null;
}

function headerDraft(raw: string | null | undefined): string {
  return prettyText(raw);
}

/** v2.0.0-a3：解码源站侧 body——`b64:` 前缀为二进制 base64，否则按文本 */
function origBodyText(raw: string | null | undefined): string {
  if (!raw) return '';
  if (raw.startsWith('b64:')) {
    try {
      const bin = atob(raw.slice(4));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      // 二进制体用 hex dump 展示，便于与原文查看一致
      return hexDump(bytes);
    } catch {
      return raw.slice(4);
    }
  }
  return prettyText(raw);
}

function fillDrafts(): void {
  const row = props.row;
  if (!row) return;
  // 客户端侧：原有字段
  drafts.client.reqHeaders = headerDraft(row.reqHeaders);
  drafts.client.respHeaders = headerDraft(row.respHeaders);
  drafts.client.reqBody = prettyText(row.reqBody);
  drafts.client.respBody = prettyText(row.respBody);
  // v2.0.0-a3 源站侧：独立字段，无记录则空（前端隐藏该块）
  drafts.origin.reqHeaders = headerDraft(row.origReqHeaders ?? null);
  drafts.origin.respHeaders = headerDraft(row.origRespHeaders ?? null);
  drafts.origin.reqBody = origBodyText(row.origReqBody);
  drafts.origin.respBody = origBodyText(row.origRespBody);
}

function setDraft(hop: HopKey, key: BlockKey, value: string): void {
  drafts[hop][key] = value;
}

/* ---------- v0.10.0 G11/D3：复制 / 格式化 / URL 解码 ---------- */
/** 一键复制当前块内容（响应体/请求体/头），不复制任何 UI 文案 */
async function copyBlock(hop: HopKey, key: BlockKey): Promise<void> {
  const text = drafts[hop][key] ?? '';
  if (!text) {
    ElMessage.warning(t('common.empty'));
    return;
  }
  try {
    await copyText(text);
    ElMessage.success(t('common.copied'));
  } catch {
    ElMessage.error(t('raw.copyFailed'));
  }
}

/** Prettier 风格格式化：JSON 2 空格 / URL 查询串逐行，写回 draft 便于复制与 replay */
function formatBlock(hop: HopKey, key: BlockKey): void {
  const text = drafts[hop][key] ?? '';
  if (!text.trim()) return;
  const formatted = formatPretty(text);
  if (formatted !== text) {
    drafts[hop][key] = formatted;
    ElMessage.success(t('detail.formatted'));
  } else {
    ElMessage.info(t('detail.noFormatChange'));
  }
}

/** decodeURIComponent 查看（多重编码最多解 3 层），写回 draft 便于复制 */
function decodeBlock(hop: HopKey, key: BlockKey): void {
  const text = drafts[hop][key] ?? '';
  if (!text.trim()) return;
  const decoded = decodeSafely(text);
  if (decoded !== text) {
    drafts[hop][key] = decoded;
    ElMessage.success(t('detail.decoded'));
  } else {
    ElMessage.info(t('detail.noDecodeChange'));
  }
}

function toggleBlock(hop: HopKey, key: BlockKey): void {
  blockOpen[hop][key] = !blockOpen[hop][key];
}

function onUnlocked(hop: HopKey, keys: string[]): void {
  unlockedKeys[hop] = keys;
}

/* ------------------------------ 详情 / 爬虫重判 ------------------------------ */
async function loadDetail(id: string): Promise<void> {
  const seq = ++detailSeq;
  const cached = detailCache.get(id);
  if (cached) {
    // 缓存命中：同步回填，避免快速切行回来时的空白闪烁
    if (props.row?.id === id) {
      Object.assign(props.row, cached);
      fillDrafts();
      detailLoading.value = false;
      detailFailed.value = false;
    }
    return;
  }
  detailLoading.value = true;
  detailFailed.value = false;
  try {
    const detail = await fetchTrafficDetail(id);
    detailCache.set(id, detail);
    // 竞态保护：只有"最后一次请求"且 row 仍是该 id 时才回填，避免旧请求覆盖新行
    if (seq !== detailSeq || props.row?.id !== id) return;
    Object.assign(props.row, detail);
    fillDrafts();
  } catch {
    // v2.0.0-a5：详情失败不再静默——既然列表行已有精简字段，就用它填草稿，
    // 至少请求行/状态/时间可见；同时给 UI 明示"详情加载失败"，而非四块凭空消失。
    if (seq === detailSeq && props.row?.id === id) {
      fillDrafts();
      detailFailed.value = true;
    }
  } finally {
    if (seq === detailSeq) detailLoading.value = false;
  }
}

function refreshDetail(): void {
  if (props.row?.id) void loadDetail(props.row.id);
}

/* ------------------------------ 单点回溯 / 请求对比 ------------------------------ */
const historyRows = ref<TrafficRow[]>([]);
const historyAnchor = ref(0);
const historyLoading = ref(false);
const historyOpen = ref(false);
const historyLoaded = ref(false);

async function loadHistory(id: string): Promise<void> {
  historyLoading.value = true;
  try {
    const result = await fetchTrafficNear(id, 12);
    historyRows.value = result.items;
    historyAnchor.value = result.anchorIndex ?? 0;
    historyLoaded.value = true;
  } catch {
    historyRows.value = [];
  } finally {
    historyLoading.value = false;
  }
}

async function toggleHistory(): Promise<void> {
  historyOpen.value = !historyOpen.value;
  if (historyOpen.value && !historyLoaded.value && props.row?.id) await loadHistory(props.row.id);
}

function pickHistory(row: TrafficRow): void {
  if (row.id === props.row?.id) return;
  emit('select', row);
  const body = document.querySelector('.traffic-drawer .drawer-body');
  body?.scrollTo({ top: 0, behavior: 'smooth' });
}

const compareOpen = ref(false);
const compareOther = ref<TrafficRow | null>(null);

// 必须在上面所有 ref 声明之后注册 immediate watch，否则回调里的 resetLocalState 会撞上 TDZ。
watch(
  () => props.row?.id,
  (id) => {
    resetLocalState();
    historyRows.value = [];
    historyAnchor.value = 0;
    historyLoaded.value = false;
    historyOpen.value = false;
    if (id) void loadDetail(id);
  },
  { immediate: true },
);

async function openCompare(): Promise<void> {
  if (!props.row?.id) return;
  if (!historyLoaded.value) await loadHistory(props.row.id);
  compareOpen.value = true;
  const candidate = historyRows.value.find((r) => r.id !== props.row?.id);
  if (candidate) await selectCompare(candidate.id);
}

async function selectCompare(id: string): Promise<void> {
  if (id === props.row?.id) return;
  try {
    compareOther.value = await fetchTrafficDetail(id);
  } catch {
    compareOther.value = null;
  }
}

const compareSides = computed<Array<{ label: string; row: TrafficRow | null }>>(() => [
  { label: t('traffic.compareSame'), row: props.row },
  { label: t('traffic.comparePick'), row: compareOther.value },
]);

/* ------------------------------ 操作区 ------------------------------ */
async function permanentBlock(): Promise<void> {
  const row = props.row;
  if (!row) return;
  try {
    await ElMessageBox.confirm(
      t('traffic.blockRouteConfirm', { path: row.path }),
      t('traffic.blockRoute'),
      { type: 'warning' },
    );
    await createTrafficInterceptRule(row);
    ElMessage.success(t('traffic.blockDone'));
  } catch (e) {
    if (e !== 'cancel' && e !== 'close' && e instanceof Error) ElMessage.error(e.message);
  }
}

function openReplayDraft(): void {
  replayOpen.value = true;
}

const replayDraft = computed(() => ({
  headers: drafts.client.reqHeaders,
  body: drafts.client.reqBody,
}));

function downloadRaw(key?: BlockKey): void {
  if (!props.row) return;
  const side: 'req' | 'resp' = (key ?? rawSide.value) === 'req' ? 'req' : 'resp';
  // F10.28：裸 URL 直下废除——改为前端认证通道 Blob 直下
  void (async () => {
    try {
      const { blob, filename } = await fetchRawBlob(props.row!.id, side);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      ElMessage.success(t('raw.downloadDone'));
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    }
  })();
}

/* ------------------------------ IP 封禁（保留原交互） ------------------------------ */
const banIpDialog = ref('');
const banMethod = ref<'drop' | 'status403'>('drop');
const banDialogOpen = computed({
  get: () => banIpDialog.value !== '',
  set: (value: boolean) => {
    if (!value) banIpDialog.value = '';
  },
});

async function toggleBan(ip: string): Promise<void> {
  if (!ip) return;
  if (!drawerBanned.value) {
    banIpDialog.value = ip;
    return;
  }
  try {
    await ElMessageBox.confirm(t('traffic.unbanConfirm', { ip }), t('traffic.banIpTitle'), { type: 'warning' });
    await unbanIp(ip);
    drawerBanned.value = false;
    emit('banned-change', ip, false);
    ElMessage.success(t('traffic.unbanDone'));
  } catch (e) {
    if (e !== 'cancel' && e !== 'close' && e instanceof Error) ElMessage.error(e.message);
  }
}

async function confirmBan(): Promise<void> {
  const ip = banIpDialog.value;
  if (!ip) return;
  try {
    await banIp(ip, t('traffic.banReason'), banMethod.value);
    drawerBanned.value = true;
    emit('banned-change', ip, true);
    banIpDialog.value = '';
    ElMessage.success(t('traffic.banDone', { ip }));
  } catch (e) {
    if (e instanceof Error) ElMessage.error(e.message);
  }
}

/* ------------------------------ 头 / 体展示 ------------------------------ */
/** 第3条：完整请求 URL（[ http://host/path ]? query），详情头部 / 请求行共用 */
const fullUrl = computed(() => (props.row ? requestUrlText(props.row) : ''));
/**
 * 第1条：链路字段常驻展示——
 * - 域名：Host 头；监听：listenIp:listenPort；IP属地：clientIpGeo；
 * - 协议：有 httpVersion 显示 HTTP/x，否则按 TLS 推断，绝不再显示光秃秃的「HTTP/—」。
 * 这些值在客户端/源站两个 hop 里都可见，不再只藏在总览卡里。
 */
const inboundDomain = computed(() => (props.row ? hostOf(props.row) : ''));
const listenAddress = computed(() => (props.row ? listenAddrOf(props.row) : ''));
const clientGeo = computed(() => geoText(props.row?.clientIpGeo));
const protocolText = computed(() => {
  const row = props.row;
  if (!row) return '—';
  const ver = String(row.httpVersion ?? '').trim();
  const tls = String(row.tlsVersion ?? '').trim();
  if (ver && tls) return `HTTP/${ver} · ${tls}`;
  if (ver) return `HTTP/${ver}`;
  if (tls) return `HTTPS · ${tls}`;
  // 没有版本字段时按是否有 TLS 给出稳妥的文本，不暴露破折号口径
  return tls ? 'HTTPS' : 'HTTP';
});
const reqHeaders = computed(() => parseHeaderPairs(props.row?.reqHeaders));
const respHeaders = computed(() => parseHeaderPairs(props.row?.respHeaders));
/** v2.0.0-a3：源站侧头独立解析（未记录时为 []），绝不与客户端侧复用 */
const origReqHeadersParsed = computed(() => parseHeaderPairs(props.row?.origReqHeaders ?? null));
const origRespHeadersParsed = computed(() => parseHeaderPairs(props.row?.origRespHeaders ?? null));

/** v2.0.0-a3：按 hop 取头——客户端侧用 req/resp，源站侧用 origReq/origResp */
function pairsFor(hop: HopKey, key: BlockKey): HeaderPair[] {
  if (hop === 'origin') {
    return key === 'reqHeaders' ? origReqHeadersParsed.value : origRespHeadersParsed.value;
  }
  return key === 'reqHeaders' ? reqHeaders.value : respHeaders.value;
}

/** v2.0.0-a3：按 hop 取头块的原始文本（用于状态行等） */
function rawHeadersFor(hop: HopKey, key: BlockKey): string | null {
  const row = props.row;
  if (!row) return null;
  if (hop === 'origin') {
    return key === 'reqHeaders' ? row.origReqHeaders ?? null : row.origRespHeaders ?? null;
  }
  return key === 'reqHeaders' ? row.reqHeaders : row.respHeaders;
}

/** v2.0.0-a5：按 hop 取体的原始字段（用于可见性判定，与 headers 一样读行数据，不依赖异步草稿） */
function rawBodyFor(hop: HopKey, key: 'reqBody' | 'respBody'): string | null | undefined {
  const row = props.row;
  if (!row) return null;
  if (hop === 'origin') return key === 'reqBody' ? row.origReqBody : row.origRespBody;
  return key === 'reqBody' ? row.reqBody : row.respBody;
}

/** v2.0.0-a3/a5：某块是否有内容——无请求/响应的整块隐藏（如丢弃连接无响应头/体）。
 *  v2.0.0-a5：改为 computed 映射一次算全，避免模板里函数式调用在 detail 异步到达后
 *  因响应式依赖追踪不稳导致 v-show 不更新（个别请求四块"全部消失"的根因）。 */
function computeBlockVisible(hop: HopKey, key: BlockKey): boolean {
  const row = props.row;
  if (!row) return false;
  if (key === 'reqHeaders' || key === 'respHeaders') return pairsFor(hop, key).length > 0;
  const raw = rawBodyFor(hop, key);
  if (raw != null && String(raw).trim().length > 0) return true;
  return !!drafts[hop][key] && drafts[hop][key].trim().length > 0;
}
const ALL_BLOCK_KEYS: BlockKey[] = ['reqHeaders', 'reqBody', 'respHeaders', 'respBody'];
const blockVisibleMap = computed(() => {
  const map: Record<HopKey, Record<BlockKey, boolean>> = {
    client: { reqHeaders: false, reqBody: false, respHeaders: false, respBody: false },
    origin: { reqHeaders: false, reqBody: false, respHeaders: false, respBody: false },
  };
  for (const hop of ['client', 'origin'] as const) {
    for (const key of ALL_BLOCK_KEYS) map[hop][key] = computeBlockVisible(hop, key);
  }
  return map;
});
function blockVisible(hop: HopKey, key: BlockKey): boolean {
  return blockVisibleMap.value[hop][key];
}

function blockSize(hop: HopKey, key: BlockKey): string {
  return sizeText(blockBytes(hop, key));
}

/** v2.0.0-a3：按 hop 计算块字节（源站侧取 orig 字段） */
function blockBytes(hop: HopKey, key: BlockKey): number {
  const row = props.row;
  if (!row) return 0;
  if (key === 'reqHeaders') return headerBytes(pairsFor(hop, key));
  if (key === 'respHeaders') return headerBytes(pairsFor(hop, key));
  if (key === 'reqBody') {
    if (hop === 'origin') return byteLen(row.origReqBody);
    return row.reqSize ?? byteLen(row.reqBody);
  }
  if (hop === 'origin') return byteLen(row.origRespBody);
  return row.respSize ?? byteLen(row.respBody);
}

/** 头块字节近似：每行 "k: v\r\n" */
function headerBytes(pairs: { key: string; value: string }[]): number {
  return pairs.reduce((n, p) => n + p.key.length + 2 + p.value.length + 2, 0);
}

function byteLen(s: string | null | undefined): number {
  return s ? new TextEncoder().encode(s).length : 0;
}

function blockContentType(hop: HopKey, key: BlockKey): string {
  if (hop === 'origin') {
    // 源站侧 content-type 从响应头里读（无单独列）
    const hdrs = key === 'respBody' || key === 'respHeaders' ? origRespHeadersParsed.value : origReqHeadersParsed.value;
    const ct = hdrs.find((h) => h.key.toLowerCase() === 'content-type')?.value ?? null;
    return shortCt(ct);
  }
  return shortCt(key === 'reqHeaders' || key === 'reqBody' ? props.row?.reqContentType : props.row?.contentType);
}

function blockLanguage(hop: HopKey, key: BlockKey): string {
  if (key === 'reqHeaders' || key === 'respHeaders') return 'json';
  if (hop === 'origin') {
    const body = key === 'reqBody' ? props.row?.origReqBody : props.row?.origRespBody;
    const ct = blockContentType(hop, key);
    return ct ? languageOf(ct, body ?? null) : 'plaintext';
  }
  return key === 'reqBody'
    ? languageOf(props.row?.reqContentType, props.row?.reqBody)
    : languageOf(props.row?.contentType, props.row?.respBody);
}

/** v2.0.0-a3：RAW 头块的状态行/请求行。响应头用 HTTP/x.x <status>；请求头用 <METHOD> <path> HTTP/x.x */
function headerStatusLine(hop: HopKey, key: BlockKey): string {
  const row = props.row;
  if (!row) return '';
  if (key === 'respHeaders') {
    const ver = row.httpVersion ? `HTTP/${row.httpVersion}` : 'HTTP/1.1';
    // 999 是内部拦截约定码，不是真实报文状态行；裸数字会让人以为上游真返回了 999
    if (row.status === 999) return `${ver} 999 (${t('common.accessDenied')})`;
    return `${ver} ${row.status}`;
  }
  return `${row.method} /${String(row.path ?? '').replace(/^\/+/, '')} ${row.httpVersion ? `HTTP/${row.httpVersion}` : 'HTTP/1.1'}`;
}

/** v2.0.0-a3：JSON 头块的状态码胶囊（仅响应头） */
function headerStatusPill(hop: HopKey, key: BlockKey): number | null {
  if (key !== 'respHeaders') return null;
  const row = props.row;
  if (!row) return null;
  return row.status > 0 ? row.status : null;
}

const identity = computed(() => {
  const row = props.row;
  if (!row) return t('detail.noIdentity');
  const parts: string[] = [];
  // F12.2：UID（accountKey）为主键先展示；渲染过滤防存量加密串长串
  const uid = safeIdentity(row.accountKey);
  if (uid) parts.push(`uid ${truncateIdentity(uid, 64)}`);
  const name = safeIdentity(row.userName);
  if (name) parts.push(truncateIdentity(name, 64));
  if (row.deviceKey) parts.push(`${t('detail.device')} ${truncateIdentity(row.deviceKey, 64)}`);
  if (row.tokenHash) parts.push(`token ${row.tokenHash.slice(0, 8)}`);
  return parts.length ? parts.join(' · ') : t('detail.noIdentity');
});

const statusClass = computed(() => {
  const status = props.row?.status ?? 0;
  if (status === 999) return 'pill--warn';
  if (status >= 500) return 'pill--bad';
  if (status >= 400) return 'pill--warn';
  return 'pill--ok';
});

/* ------------------------------ v0.11.7：流量 ID / 拦截原因 / 待识别反查 ------------------------------ */
async function copyTrafficId(): Promise<void> {
  const id = props.row?.id;
  if (!id) return;
  try {
    await copyText(id);
    ElMessage.success(t('traffic.idCopied'));
  } catch {
    ElMessage.error(t('common.failed'));
  }
}

/** 拦截原因（后端只在被拦截的行上返回 blockReason） */
const blockInfo = computed(() => blockReasonOf(props.row));

/** 仍停在「待识别」的设备号：16 位 hex，尚未反查到真人 */
const pendingDeviceId = computed(() => {
  const row = props.row;
  if (!row) return '';
  if (isPendingDeviceIdentity(row.userName)) return String(row.userName);
  if (isPendingDeviceIdentity(row.accountKey)) return String(row.accountKey);
  if (isPendingDeviceIdentity(row.deviceKey)) return String(row.deviceKey);
  return '';
});

const lookupBusy = ref(false);
async function retryLookup(): Promise<void> {
  const did = pendingDeviceId.value;
  if (!did || lookupBusy.value) return;
  lookupBusy.value = true;
  try {
    const res = await retryDeviceLookup(did);
    if (res.ok) {
      ElMessage.success(t('detail.lookupDone', { n: res.matched }));
      refreshDetail();
    } else {
      ElMessage.warning(res.message || t('detail.lookupFailed'));
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('detail.lookupFailed'));
  } finally {
    lookupBusy.value = false;
  }
}

const upstreamHost = computed(() => {
  const url = props.row?.upstreamUrl;
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
});
// F10.16/F10.23：时间线已迁入 WaterfallPanel（分侧独立数据 + scaleSegmentWidths 对数刻度），
// TrafficDrawer 不再自带 barStyle/segments/log 映射逻辑。
</script>

<template>
  <NDrawer
    v-model:show="visible"
    :placement="isMobile ? 'bottom' : 'right'"
    :width="isMobile ? undefined : 820"
    :height="isMobile ? '100%' : undefined"
    class="traffic-drawer"
  >
    <NDrawerContent>
      <template #header>
        <div v-if="row" class="dhead">
          <span class="pill pill--mono">{{ row.method }}</span>
          <span v-if="row.kind === 'auth'" class="mono dpath">{{ t('traffic.authRequest') }}</span>
          <span v-else class="mono dpath ellipsis" :title="fullUrl">{{ fullUrl }}</span>
          <span class="pill" :class="statusClass">{{ statusText(row.status, t('common.accessDenied')) }}</span>
          <span class="mono muted">{{ formatTime(row.ts) }}</span>
          <!-- v0.11.7：流量 ID（点一下复制，可粘到流量页筛选弹窗精确回查） -->
          <button class="tid-chip mono" type="button" :title="t('traffic.copyId')" @click="copyTrafficId">
            {{ t('traffic.trafficId') }} {{ row.id }}
          </button>
        </div>
        <div v-else class="dhead">
          <span class="mono muted">{{ t('detail.title') }}</span>
        </div>
      </template>

      <div v-if="row" class="drawer-body">
      <!-- v0.11.7：拦截原因面板（999 / IP 封禁 / WAF 名单 / 设备封禁 / drop 规则） -->
      <section v-if="blockInfo" class="block-panel">
        <div class="block-head">
          <span class="pill pill--bad">{{ t('block.title') }}</span>
          <span class="block-source">{{ blockSourceLabel(blockInfo.source) }}</span>
          <span v-if="blockInfo.method" class="pill pill--mono">{{ blockMethodLabel(blockInfo.method) }}</span>
          <span v-if="blockInfo.active === false" class="pill pill--warn">{{ t('block.inactive') }}</span>
        </div>
        <div class="block-rows">
          <div v-if="blockInfo.reason" class="block-row">
            <span class="label">{{ t('block.reason') }}</span>
            <span class="mono">{{ blockInfo.reason }}</span>
          </div>
          <div v-if="blockInfo.ruleName || blockInfo.ruleId" class="block-row">
            <span class="label">{{ t('block.rule') }}</span>
            <span class="mono">{{ blockInfo.ruleName || blockInfo.ruleId }}</span>
          </div>
          <div v-if="blockInfo.waf?.list" class="block-row">
            <span class="label">{{ t('block.list') }}</span>
            <span class="mono">{{ blockInfo.waf.list }}{{ blockInfo.waf.kind ? `（${blockInfo.waf.kind}）` : '' }}</span>
          </div>
          <div v-if="blockInfo.source === 'ip_banned'" class="block-row">
            <span class="label">{{ t('block.expiresAt') }}</span>
            <span class="mono">{{ blockInfo.expiresAt ? formatTime(blockInfo.expiresAt) : t('block.permanent') }}</span>
          </div>
          <div v-if="blockInfo.note" class="block-row">
            <span class="label">{{ t('block.note') }}</span>
            <span class="mono muted">{{ blockInfo.note }}</span>
          </div>
        </div>
        <p class="block-hint">{{ t('traffic.blockReasonHint') }}</p>
      </section>

      <!-- v0.11.7：设备号仍停在「待识别」时给出手动重试入口（服务端反查 + 历史归集） -->
      <section v-if="pendingDeviceId" class="pending-panel">
        <span class="pending-badge">{{ t('detail.pendingDevice') }}</span>
        <span class="mono pending-id">{{ pendingDeviceId }}</span>
        <span class="grow"></span>
        <button class="btn btn--sm" type="button" :disabled="lookupBusy" @click="retryLookup">
          {{ lookupBusy ? t('common.loading') : t('detail.retryLookup') }}
        </button>
      </section>

      <CrawlerScoreBar :row="row" @changed="refreshDetail" />

      <!-- F10.4：左侧主机图标竖排 + 右侧详情（替代三个 Tab 按钮） -->
      <div class="hop-layout">
        <HostRail v-model="activeTab" :has-upstream="hasUpstream" :headers="row.reqHeaders" />

        <div class="hop-pane">
      <!-- ------------------------------ 总览 ------------------------------ -->
      <div v-if="activeTab === 'overview'" class="tab-pane">
        <OverviewPanel
          :row="row"
          :has-upstream="hasUpstream"
          :headers="reqHeaders"
          :unlocked-keys="unlockedKeys.client"
          :body-override="drafts.client.reqBody || null"
          @replay="replayOpen = true"
          @replay-draft="openReplayDraft"
          @generate="jumpToRulesPrefill"
          @block="permanentBlock"
          @compare="openCompare"
          @host-html="hostHtmlOpen = true"
          @jump="activeTab = $event"
        />
      </div>

      <!-- ------------------------ 客户端→代理 / 代理→源站 ------------------------ -->
      <div
        v-for="hop in hopTabs"
        v-show="activeTab === hop"
        :key="hop"
        class="tab-pane"
      >
        <section class="conn">
          <div class="conn-cell">
            <!-- v2.0.0-a14：与流量列表「来源 IP」列严格同名字段（clientIp），避免误把出口 IP 当客户端 -->
            <span class="label">{{ t('traffic.clientIp') }}</span>
            <span class="mono">{{ row.clientIp || t('common.none') }}</span>
            <NButton
              v-if="row.clientIp"
              text
              size="small"
              :type="drawerBanned ? 'warning' : 'error'"
              class="ip-ban-btn"
              @click="toggleBan(row.clientIp)"
            >
              {{ drawerBanned ? t('traffic.unbanIp') : t('traffic.banIp') }}
            </NButton>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('detail.upstream') }}</span>
            <span class="mono">
              {{ row.upstreamIp || t('common.none') }}{{ row.upstreamPort ? `:${row.upstreamPort}` : '' }}
              <span v-if="upstreamHost" class="muted"> · {{ upstreamHost }}</span>
              <span v-if="!row.upstreamUrl" class="muted"> · {{ t('detail.noUpstream') }}</span>
            </span>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('overview.domain') }}</span>
            <span class="mono">{{ inboundDomain || t('common.none') }}</span>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('overview.listen') }}</span>
            <span class="mono">{{ listenAddress || t('common.none') }}</span>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('overview.geo') }}</span>
            <span class="mono">{{ clientGeo || t('common.none') }}</span>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('detail.protocol') }}</span>
            <span class="mono">{{ protocolText }}</span>
          </div>
          <div class="conn-cell">
            <span class="label">{{ t('detail.identity') }}</span>
            <span class="mono">{{ identity }}</span>
          </div>
          <div class="conn-cell conn-cell--wide">
            <span class="label">{{ t('detail.requestLine') }}</span>
            <span class="mono">
              <template v-if="row.kind === 'auth'">{{ t('traffic.authRequest') }}</template>
              <template v-else>{{ row.method }} {{ fullUrl }}</template>
              <span class="muted"> · {{ sizeText(row.respSize) }}</span>
            </span>
          </div>
          <!-- F10.24：规则匹配区块移至总览面板主机详情卡下方（conn 内不再重复渲染） -->
        </section>

        <!-- F10.16：分侧 waterfall（客户端侧含入站 TLS；源站侧 DNS/TCP/TLS 合计/等待/下载） -->
        <WaterfallPanel :row="row" :side="hop === 'origin' ? 'origin' : 'client'" />

        <div v-if="row.errorType" class="error-bar">
          <div class="row">
            <span class="pill pill--bad">{{ t('detail.errorTitle') }}</span>
            <span class="mono">{{ row.errorType }}</span>
          </div>
          <div class="mono err-msg">{{ row.errorMessage }}</div>
        </div>

        <!-- v2.0.0-a5：详情按需加载的明确反馈——此前 detail 慢/失败时四块静默消失，被当成数据丢失 -->
        <div v-if="detailLoading" class="detail-notice">
          <span class="detail-spinner"></span>
          <span>{{ t('detail.loadingBody') }}</span>
        </div>
        <div v-else-if="detailFailed" class="detail-notice detail-notice--err">
          <span>{{ t('detail.loadFailed') }}</span>
          <button type="button" @click="loadDetail(row.id)">{{ t('common.retry') }}</button>
        </div>

        <!-- v2.0.0-a3：四部分按需显示（无请求/响应的整块隐藏）；头用 HeaderBlock，体用可编辑 CodeEditor -->
        <section
          v-for="block in BLOCK_DEFS"
          v-show="blockVisible(hop, block.key)"
          :key="block.key"
          :data-hop="hop"
          class="block-block"
        >
          <button class="blk-head" type="button" @click="toggleBlock(hop, block.key)">
            <span class="blk-title">{{ t(block.titleKey) }}</span>
            <span class="pill pill--mono">{{ blockSize(hop, block.key) }}</span>
            <span v-if="blockContentType(hop, block.key)" class="pill pill--mono">{{ blockContentType(hop, block.key) }}</span>
            <span class="grow"></span>
            <LucideIcon class="chev" :class="{ open: blockOpen[hop][block.key] }" name="chevron-down" :size="14" />
          </button>

          <div v-if="blockOpen[hop][block.key]" class="blk-body">
            <HeaderBlock
              v-if="block.key === 'reqHeaders' || block.key === 'respHeaders'"
              :pairs="pairsFor(hop, block.key)"
              :title="t(block.titleKey)"
              :model-value="drafts[hop][block.key]"
              :reset-key="`${row.id}-${hop}-${block.key}`"
              :editable="true"
              :status-line="headerStatusLine(hop, block.key)"
              :status="headerStatusPill(hop, block.key)"
              @update:model-value="setDraft(hop, block.key, $event)"
              @update:unlocked="onUnlocked(hop, $event)"
            />
            <template v-else>
              <div class="body-head">
                <span class="label">{{ t(block.titleKey) }}</span>
                <span class="mono muted">{{ blockContentType(hop, block.key) || t('common.none') }}</span>
              </div>
              <MediaPreview
                v-if="block.key === 'respBody' && hop === 'client'"
                :traffic-id="row.id"
                :content-type="row.contentType"
                :size="row.respSize"
              />
              <!-- v2.0.0-a3：文本 / HEX 查看切换（AI 聊天工具式小图标） -->
              <div class="body-viewbar">
                <div class="view-switch">
                  <button type="button" :class="{ on: bodyViewMode[hop][block.key] === 'text' }"
                    :title="t('raw.textMode')" @click="bodyViewMode[hop][block.key] = 'text'">
                    {{ t('raw.textMode') }}
                  </button>
                  <button type="button" :class="{ on: bodyViewMode[hop][block.key] === 'hex' }"
                    :title="t('raw.hexMode')" @click="bodyViewMode[hop][block.key] = 'hex'">
                    {{ t('raw.hexMode') }}
                  </button>
                </div>
              </div>
              <CodeEditor
                v-if="bodyViewMode[hop][block.key] === 'text'"
                :model-value="drafts[hop][block.key]"
                :language="blockLanguage(hop, block.key)"
                :min-height="90"
                :max-height="360"
                @update:model-value="setDraft(hop, block.key, $event)"
              />
              <pre v-else class="body-hex mono">{{ bodyDisplay(hop, block.key) || t('common.none') }}</pre>
              <div class="mono muted edit-hint">{{ t('detail.editHint') }}</div>
              <!-- v2.0.0-a3：操作图标化（类似 AI 聊天工具回复后的小图标） -->
              <div class="body-actions">
                <button class="act-icon" type="button" :title="t('detail.copyBody')" :aria-label="t('detail.copyBody')" @click="copyBlock(hop, block.key)">
                  <LucideIcon name="copy" :size="15" />
                </button>
                <button class="act-icon" type="button" :title="t('detail.formatBody')" :aria-label="t('detail.formatBody')" @click="formatBlock(hop, block.key)">
                  <LucideIcon name="align-left" :size="15" />
                </button>
                <button class="act-icon" type="button" :title="t('detail.decodeBody')" :aria-label="t('detail.decodeBody')" @click="decodeBlock(hop, block.key)">
                  <LucideIcon name="link" :size="15" />
                </button>
                <button class="act-icon" type="button" :title="t('detail.useDraftReplay')" :aria-label="t('detail.useDraftReplay')" @click="openReplayDraft">
                  <LucideIcon name="play" :size="15" />
                </button>
                <!-- 原文下载端点仅覆盖客户端侧；源站侧内联查看已含真实字节，不复用客户端原文 -->
                <template v-if="hop === 'client'">
                  <button class="act-icon" type="button" :title="t('raw.view')" :aria-label="t('raw.view')" @click="openRaw(block.key)">
                    <LucideIcon name="eye" :size="15" />
                  </button>
                  <button class="act-icon" type="button" :title="t('raw.download')" :aria-label="t('raw.download')" @click="downloadRaw(block.key)">
                    <LucideIcon name="download" :size="15" />
                  </button>
                </template>
              </div>
            </template>
          </div>
        </section>

        <!-- 单点回溯：仅客户端面板，复用原 UI -->
        <section v-if="hop === 'client'" class="hist">
          <button class="hist-head hist-toggle" type="button" @click="toggleHistory">
            <span class="label">{{ t('traffic.history') }}</span>
            <span class="grow"></span>
            <span class="mono muted">{{ historyOpen ? t('traffic.historyHint') : t('traffic.historyExpand') }}</span>
            <LucideIcon class="chev" :class="{ open: historyOpen }" name="chevron-down" :size="13" />
          </button>
          <div v-if="!historyOpen" class="mono muted hist-empty">{{ t('traffic.historyExpand') }}</div>
          <div v-else-if="historyLoading" class="mono muted hist-empty">{{ t('common.loading') }}</div>
          <div v-else-if="historyRows.length <= 1" class="mono muted hist-empty">{{ t('traffic.historyEmpty') }}</div>
          <div v-else class="hist-list">
            <button
              v-for="(item, index) in historyRows"
              :key="item.id"
              class="hist-row"
              :class="{ anchor: index === historyAnchor }"
              type="button"
              @click="pickHistory(item)"
            >
              <span class="hist-dot" aria-hidden="true"></span>
              <span class="mono hist-time">{{ formatTime(item.ts) }}</span>
              <span class="pill pill--mono hist-status" :class="item.status >= 400 ? 'pill--bad' : 'pill--ok'">{{ statusText(item.status, t('common.accessDenied')) }}</span>
              <span class="mono muted hist-ms">{{ item.durationMs }}ms</span>
              <span class="mono muted hist-size">{{ sizeText(item.respSize) }}</span>
            </button>
          </div>
        </section>
      </div>
        </div>
      </div>
    </div>

    <ReplayPanel v-model="replayOpen" :row="row" :draft="replayDraft" />
    <RawBodyViewer v-model="rawOpen" :row="row" :side="rawSide" />
    <HostHtmlDialog v-model="hostHtmlOpen" />

    <!-- 请求对比：当前请求 vs 同路径历史（复用 trafficNear） -->
    <NModal
      :show="compareOpen"
      preset="card"
      :title="t('traffic.compareTitle')"
      :style="{ width: 'min(760px, 96vw)' }"
      :bordered="false"
      @update:show="compareOpen = $event"
    >
      <div v-if="historyLoading" class="mono muted">{{ t('common.loading') }}</div>
      <div v-else-if="historyRows.length <= 1" class="mono muted">{{ t('traffic.compareEmpty') }}</div>
      <div v-else class="compare-layout">
        <div class="compare-picker">
          <button
            v-for="item in historyRows.filter((r) => r.id !== row?.id)"
            :key="item.id"
            class="compare-pick"
            :class="{ on: compareOther?.id === item.id }"
            type="button"
            @click="selectCompare(item.id)"
          >
            <span class="mono">{{ formatTime(item.ts) }}</span>
            <span class="pill pill--mono">{{ statusText(item.status, t('common.accessDenied')) }}</span>
          </button>
        </div>
        <div class="compare-grid">
          <div v-for="side in compareSides" :key="side.label" class="compare-col">
            <div class="compare-title">{{ side.label }}</div>
            <template v-if="side.row">
              <div class="compare-line mono">{{ side.row.method }} /{{ side.row.path }}</div>
              <div class="compare-line mono">{{ t('detail.status') }}: {{ statusText(side.row.status, t('common.accessDenied')) }}</div>
              <div class="compare-line mono">{{ t('detail.duration') }}: {{ side.row.durationMs }}ms</div>
              <div class="compare-line mono">{{ t('detail.size') }}: {{ sizeText(side.row.respSize) }}</div>
              <div class="compare-label">{{ t('detail.respBody') }}</div>
              <CodeViewer :value="prettyText(side.row.respBody)" :language="blockLanguage('client', 'respBody')" :max-height="220" />
            </template>
            <div v-else class="mono muted">{{ t('traffic.compareEmpty') }}</div>
          </div>
        </div>
      </div>
    </NModal>

    <!-- 封禁方式选择：丢弃连接（999）或返回 403 -->
    <NModal
      :show="banDialogOpen"
      preset="card"
      :title="t('traffic.banIpTitle')"
      :style="{ width: 'min(360px, 92vw)' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      @update:show="banDialogOpen = $event"
    >
      <p class="ban-dialog-ip mono">{{ banIpDialog }}</p>
      <NRadioGroup v-model:value="banMethod" class="ban-method">
        <NRadio value="drop">{{ t('traffic.banMethodDrop') }}</NRadio>
        <NRadio value="status403">{{ t('traffic.banMethod403') }}</NRadio>
      </NRadioGroup>
      <template #footer>
        <NButton @click="banDialogOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="error" @click="confirmBan">{{ t('traffic.banIp') }}</NButton>
      </template>
    </NModal>
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped>
.drawer-body {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.dhead {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  min-width: 0;
}
.dpath {
  font-size: var(--text-md);
  color: var(--ink);
  max-width: 46vw;
}
/* v0.11.7：页头流量 ID（可点复制） */
.tid-chip {
  appearance: none;
  border: 1px dashed var(--line);
  border-radius: 999px;
  background: var(--field);
  color: var(--muted);
  font-size: var(--text-2xs);
  padding: 3px var(--sp-2);
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tid-chip:hover {
  color: var(--accent);
  border-color: var(--accent-24);
}
/* v0.11.7：拦截原因面板 */
.block-panel {
  border: 1px solid color-mix(in srgb, var(--bad) 35%, var(--line));
  border-radius: var(--radius-panel);
  background: var(--surface);
  padding: var(--sp-3) var(--sp-3);
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-width: 0;
}
.block-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.block-source {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--bad);
}
.block-rows {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}
.block-row {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  font-size: var(--text-xs);
  color: var(--ink-2);
  min-width: 0;
}
.block-row .label {
  flex: 0 0 auto;
  font-size: var(--text-2xs);
  color: var(--muted);
  min-width: 64px;
}
.block-row .mono {
  min-width: 0;
  word-break: break-all;
}
.block-hint {
  margin: 0;
  font-size: var(--text-2xs);
  color: var(--muted);
}
/* v0.11.7：待识别设备号 + 手动重试反查 */
.pending-panel {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--accent-24);
  border-radius: var(--ctl-radius);
  background: var(--accent-8);
}
.pending-id {
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* F10.4：左 rail + 右详情（rail 34px，间距 10px）；移动端 rail 收窄 */
.hop-layout {
  display: flex;
  gap: var(--sp-3);
  align-items: flex-start;
  min-width: 0;
}
.hop-pane {
  flex: 1;
  min-width: 0;
}
.tab-pane {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  min-width: 0;
}

/* 连接面板 */
.conn {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px;
  background: var(--line-soft);
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-tile);
  overflow: hidden;
}
.conn-cell {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  padding: var(--sp-3) var(--sp-4);
  background: var(--surface);
  min-width: 0;
}
.conn-cell .mono {
  word-break: break-all;
  color: var(--ink-2);
}
.conn-cell--wide {
  grid-column: 1 / -1;
}
.error-bar {
  padding: var(--sp-3) var(--sp-4);
  border-radius: var(--ctl-radius);
  background: var(--field);
  border: 1px solid var(--bad);
}
.err-msg {
  margin-top: 6px;
  font-size: var(--text-xs);
  color: var(--bad);
  word-break: break-all;
}

/* v2.0.0-a5：详情按需加载反馈 */
.detail-notice {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  margin-bottom: 10px;
  font-size: var(--text-sm);
  color: var(--muted, #888);
  background: var(--field);
  border-radius: var(--ctl-radius);
}
.detail-notice button {
  margin-left: auto;
  border: 1px solid var(--border, #444);
  background: transparent;
  color: inherit;
  border-radius: 6px;
  padding: 2px var(--sp-3);
  cursor: pointer;
}
.detail-notice--err {
  color: var(--bad);
}
.detail-spinner {
  width: 13px;
  height: 13px;
  border: 2px solid var(--border, #555);
  border-top-color: var(--accent, #5b8def);
  border-radius: 50%;
  animation: detail-spin 0.8s linear infinite;
  flex: none;
}
@keyframes detail-spin {
  to { transform: rotate(360deg); }
}

/* 移动端（btt 全屏抽屉）上下滑动手感修复，兼容 Firefox Android。
 *
 * 历史 bug：`touch-action: pan-y` 在 Firefox 移动版上会把纵向手势交给 JS、
 * 反而让原生滚动失效（表现为「划不动」）；同时 el-drawer__body 没有显式的
 * overflow-y / min-height，flex 子项在 Firefox 下高度被内容撑开而不产生滚动容器。
 *
 * 修复要点（对 WebKit / Gecko 都成立）：
 *   1. 显式 overflow-y:auto + min-height:0，确保形成可滚动容器；
 *   2. touch-action 用 auto（交回浏览器原生触摸滚动），不再强制 pan-y；
 *   3. overscroll-behavior:contain 隔离滚动链，滑到底不带走背后页面；
 *   4. -webkit-overflow-scrolling:touch 仅作 WebKit 惯性滚动增强，Firefox 忽略它无副作用。 */
.traffic-drawer :deep(.n-drawer-body-content-wrapper) {
  overflow-y: auto;
  overflow-x: hidden;
  min-height: 0;
  overscroll-behavior: contain;
  overscroll-behavior-y: contain;
  touch-action: auto;
  -webkit-overflow-scrolling: touch;
}
/* 抽屉内可横向/纵向滚动的代码块、hex、表格：隔离滚动链，滑到底不带动抽屉 */
.drawer-body :deep(.body-hex),
.drawer-body :deep(pre),
.drawer-body :deep(.n-data-table-base-table-body) {
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  /* 代码块允许两个方向滚动，别让 touch-action 卡住 Firefox */
  touch-action: pan-x pan-y;
}

/* 时间线已迁入 WaterfallPanel（F10.16/F10.23） */

/* 四块折叠 */
.block-block {
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  background: var(--surface);
  overflow: hidden;
}
.blk-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  padding: var(--sp-3) var(--sp-4);
  background: var(--surface);
  border: 0;
  border-bottom: 1px solid var(--line-soft);
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}
.blk-title {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--ink);
}
.chev {
  color: var(--muted);
  transition: transform 0.18s ease;
}
.chev.open {
  transform: rotate(180deg);
}
.blk-body {
  padding: var(--sp-3) var(--sp-4) var(--sp-4);
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.body-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
}
.edit-hint {
  font-size: var(--text-2xs);
}
/* v2.0.0-a3：体查看模式切换 */
.body-viewbar {
  display: flex;
  align-items: center;
  margin-bottom: 6px;
}
.view-switch {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 999px;
  overflow: hidden;
}
.view-switch button {
  appearance: none;
  border: 0;
  background: var(--surface);
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-2xs);
  padding: 3px var(--sp-3);
  cursor: pointer;
}
.view-switch button.on {
  background: var(--accent-16);
  color: var(--accent);
  font-weight: 700;
}
.body-hex {
  margin: 0;
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  color: var(--ink-2);
  font-size: var(--text-xs);
  line-height: 1.5;
  white-space: pre;
  overflow: auto;
  max-height: 360px;
}
/* v2.0.0-a3：图标化操作按钮（AI 聊天工具风格） */
.body-actions {
  display: flex;
  gap: 2px;
  flex-wrap: wrap;
  align-items: center;
}
.act-icon {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  width: 30px;
  height: 30px;
  display: inline-grid;
  place-items: center;
  border-radius: 7px;
  transition: background 0.15s ease, color 0.15s ease;
}
.act-icon:hover {
  background: var(--hover-bg, var(--field));
  color: var(--accent);
}

/* 单点回溯 */
.hist {
  margin: 4px 0 14px;
}
.hist-head {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  margin-bottom: 6px;
}
.hist-head .mono {
  font-size: var(--text-2xs);
}
.hist-toggle {
  width: 100%;
  appearance: none;
  border: 0;
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  padding: var(--sp-1) 0;
}
.hist-toggle:hover .label {
  color: var(--accent);
}
.hist-empty {
  font-size: var(--text-xs);
  padding: var(--sp-2) 2px;
}
.hist-list {
  max-height: 208px;
  overflow-y: auto;
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.hist-row {
  display: grid;
  grid-template-columns: 12px minmax(0, 1fr) 44px 60px 64px;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border: 0;
  border-bottom: 1px solid var(--line-soft);
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease;
}
.hist-row:last-child {
  border-bottom: 0;
}
.hist-row:hover {
  background: var(--accent-8);
}
.hist-row.anchor {
  background: var(--accent-16);
}
.hist-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--line);
  justify-self: center;
}
.hist-row.anchor .hist-dot {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-16);
}
.hist-time {
  font-size: var(--text-xs);
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hist-status {
  justify-self: start;
}
.hist-ms,
.hist-size {
  font-size: var(--text-2xs);
  text-align: right;
  white-space: nowrap;
}
.geo {
  display: block;
  font-size: var(--text-2xs);
  margin-top: 2px;
}

/* 请求对比 */
.compare-layout {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.compare-picker {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  max-height: 96px;
  overflow-y: auto;
}
.compare-pick {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  font-size: var(--text-2xs);
  padding: 3px var(--sp-2);
  cursor: pointer;
}
.compare-pick.on {
  border-color: var(--accent-24);
  background: var(--accent-8);
}
.compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.compare-col {
  min-width: 0;
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  padding: var(--sp-3);
}
.compare-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--accent);
  margin-bottom: 6px;
}
.compare-line {
  font-size: var(--text-2xs);
  color: var(--ink-2);
  word-break: break-all;
}
.compare-label {
  font-size: var(--text-xs);
  color: var(--muted);
  margin: 8px 0 4px;
}
.ban-dialog-ip {
  font-size: var(--text-sm);
  word-break: break-all;
  margin: 0 0 10px;
}
.ban-method {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-1);
}

@media (max-width: 899px) {
  .conn {
    grid-template-columns: 1fr;
  }
  .dpath {
    max-width: 60vw;
  }
  .compare-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 720px) {
  .hist-row {
    grid-template-columns: 10px minmax(0, 1fr) 40px 54px;
  }
  .hist-size {
    display: none;
  }
}
</style>
