<script setup lang="ts">
import { computed, defineAsyncComponent, h, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { NButton, NCheckbox, NDataTable, NInput, NInputNumber, NModal, NSelect, NSlider, NSwitch } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import { RouterLink } from 'vue-router';
import PageHeader from '../components/PageHeader.vue';
import ClusterPanel from '../components/ClusterPanel.vue';
import CdnPanel from '../components/CdnPanel.vue';
import ApiDocsPanel from '../components/ApiDocsPanel.vue';
import { withBase } from '../base';
import { downloadText, exportBackup, exportConfig, fetchOtaSources, getUnderAttack, gql, listManagedFolders, previewBackup, restoreBackup, setUnderAttack, updateOtaFullUrl } from '../api';
import type { OtaSource, UnderAttackStatus } from '../types';
import ConfigImportDialog from '../components/ConfigImportDialog.vue';
import { locale, setLocale, t, type Locale } from '../i18n';
import { ACCENTS, useThemeStore } from '../stores/theme';
import { useQueryTab } from '../composables/useQueryTab';
import {
  DEFAULT_DRAG_PRESS_MS,
  normalizeDragPressMs,
  setDragPressMs,
} from '../composables/useDragPress';
import {
  setUiDensity,
  normalizeUiDensity,
  DEFAULT_UI_DENSITY,
  UI_DENSITIES,
  type UiDensity,
} from '../composables/useUiDensity';
import { readSilentRefresh, writeSilentRefresh, writeOnboardingDone } from '../utils/prefs';
import type { AuditLog, WafPresetInfo } from '../types';
import { formatTime } from '../utils/time';
import { auditActionText } from '../utils/audit-text';

const theme = useThemeStore();

/**
 * F10.11 设置单层化：分类锚点 + 原独立子页（统计/插件/日志/关于）内嵌为 section。
 * 状态走 ?section=，旧 /settings/plugins、/stats、/plugins、/about 路由 redirect。
 * 任何设置项 ≤2 次点击可达（dock 设置 → 左侧分类，无二级导航）。
 * F11.2：「界面语言 / 主题」归入「外观」分组，原「常规」分组移除（旧 ?section=general 链接回退到默认外观页）。
 */
const cat = useQueryTab(
  'section',
  ['appearance', 'console', 'network', 'security', 'apikey', 'ipban', 'antibot', 'cluster', 'cdn', 'config', 'audit', 'stats', 'plugins', 'docs', 'logs', 'about'],
  'appearance',
);

/** 集群面板（v2.0.0-a14）：切到该分类时加载节点列表 */
const clusterPanel = ref<InstanceType<typeof ClusterPanel> | null>(null);
/** CDN 面板（v2.0.0-a14） */
const cdnPanel = ref<InstanceType<typeof CdnPanel> | null>(null);

const StatsManageView = defineAsyncComponent(() => import('./StatsManageView.vue'));
const PluginsView = defineAsyncComponent(() => import('./PluginsView.vue'));
const DocsView = defineAsyncComponent(() => import('./DocsView.vue'));
const IpBanPanel = defineAsyncComponent(() => import('../components/IpBanPanel.vue'));
const CrawlerSettingsPanel = defineAsyncComponent(() => import('../components/CrawlerSettingsPanel.vue'));
const LogsView = defineAsyncComponent(() => import('./LogsView.vue'));
const AboutView = defineAsyncComponent(() => import('./AboutView.vue'));

/**
 * 概览静默刷新（SSE）开关。
 * 存 localStorage（cc-silent-refresh），DashboardView 挂载时读取；
 * 关闭后概览页退回 30s 轮询，避免弱网环境下的长连接占用。
 */
const silentRefresh = ref<boolean>(readSilentRefresh());

function setSilentRefresh(on: boolean): void {
  silentRefresh.value = on;
  writeSilentRefresh(on);
}

/** 审计日志 */
const auditLogs = ref<AuditLog[]>([]);
const auditTotal = ref(0);
async function loadAudit(): Promise<void> {
  try {
    const data = await gql<{ auditLogs: { items: AuditLog[]; total: number } }>(
      `query Audit($limit: Int) { auditLogs(limit: $limit) { total items { id action target operator sourceIp geo detail createdAt } } }`,
      { limit: 100 },
    );
    auditLogs.value = data.auditLogs.items;
    auditTotal.value = data.auditLogs.total;
  } catch {
    auditLogs.value = [];
  }
}
watch(cat, (next) => {
  if (next === 'audit') void loadAudit();
  if (next === 'security') {
    void loadWaf();
    void loadUnderAttack();
  }
  if (next === 'cluster') void clusterPanel.value?.load();
  if (next === 'cdn') void cdnPanel.value?.load();
});

/* ---------- Under Attack 应急限流（热生效，独立于需保存的表单） ---------- */
const underAttack = ref<UnderAttackStatus | null>(null);
const underAttackBusy = ref(false);
async function loadUnderAttack(): Promise<void> {
  try {
    underAttack.value = await getUnderAttack();
  } catch {
    underAttack.value = null;
  }
}
async function toggleUnderAttack(on: boolean): Promise<void> {
  if (underAttackBusy.value) return;
  underAttackBusy.value = true;
  try {
    underAttack.value = await setUnderAttack(on);
    ElMessage.success(on ? t('underAttack.enabledMsg') : t('underAttack.disabledMsg'));
  } catch (e) {
    ElMessage.error(String(e));
    await loadUnderAttack();
  } finally {
    underAttackBusy.value = false;
  }
}

/* ---------------------------- WAF 预设组 ---------------------------- */
/**
 * 预设的名称 / 说明以后端为准，但前端有自己的翻译键：
 * 后端文案是中文的，英文界面下用 wafLabel/wafDesc 覆盖，缺键时回退后端文本。
 */
const wafPresets = ref<WafPresetInfo[]>([]);
const wafLoading = ref(false);
const wafBusy = ref('');

const WAF_LABEL: Record<string, string> = {
  sqli: 'waf.sqli',
  xss: 'waf.xss',
  traversal: 'waf.traversal',
  exploit: 'waf.exploit',
};
const WAF_DESC: Record<string, string> = {
  sqli: 'waf.descSqli',
  xss: 'waf.descXss',
  traversal: 'waf.descTraversal',
  exploit: 'waf.descExploit',
};

function wafLabel(key: string, fallback: string): string {
  const dictKey = WAF_LABEL[key];
  return dictKey ? t(dictKey) : fallback;
}

function wafDesc(key: string, fallback: string): string {
  const dictKey = WAF_DESC[key];
  return dictKey ? t(dictKey) : fallback;
}

async function loadWaf(): Promise<void> {
  wafLoading.value = true;
  try {
    const data = await gql<{ wafPresets: WafPresetInfo[] }>(
      `query { wafPresets { key name description enabled ruleCount } }`,
    );
    wafPresets.value = data.wafPresets ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('waf.loadFailed'));
  } finally {
    wafLoading.value = false;
  }
}

async function toggleWaf(preset: WafPresetInfo, enabled: boolean): Promise<void> {
  wafBusy.value = preset.key;
  try {
    const mutation = enabled ? 'enableWafPreset' : 'disableWafPreset';
    const data = await gql<{ result: number }>(
      `mutation($key: String!) { result: ${mutation}(key: $key) }`,
      { key: preset.key },
    );
    const count = data.result;
    ElMessage.success(enabled ? t('waf.enabledMsg', { n: count }) : t('waf.disabledMsg', { n: count }));
    await loadWaf();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('waf.toggleFailed'));
    await loadWaf();
  } finally {
    wafBusy.value = '';
  }
}

const categories = computed<Array<{ id: string; label: string }>>(() => [
  { id: 'appearance', label: t('settingsExtra.catAppearance') },
  { id: 'console', label: t('settingsExtra.catConsole') },
  { id: 'network', label: t('settingsExtra.catNetwork') },
  { id: 'security', label: t('settingsExtra.catSecurity') },
  // v0.11.3：API 密钥独立入口（原先藏在「安全」页深处，运维找不到）
  { id: 'apikey', label: t('settingsExtra.catApiKey') },
  // v0.11.4：IP 封禁列表独立入口（原先混在插件页）
  { id: 'ipban', label: t('settingsExtra.catIpBan') },
  // v0.11.6：智能反爬从「IP 封禁」页拆出来独立成项（封禁是结果，反爬是策略）
  { id: 'antibot', label: t('settingsExtra.catAntibot') },
  // v2.0.0-a14：集群 master/slave 管理
  { id: 'cluster', label: t('cluster.title') },
  // v2.0.0-a14：CDN 缓存
  { id: 'cdn', label: t('cdn.title') },
  { id: 'config', label: t('config.title') },
  { id: 'audit', label: t('settingsExtra.catAudit') },
  // 原独立子页下沉为 section（F10.11 设置单层化）
  { id: 'stats', label: t('nav.stats') },
  { id: 'plugins', label: t('nav.plugins') },
  { id: 'docs', label: t('settingsExtra.catDocs') },
  { id: 'logs', label: t('nav.logs') },
  { id: 'about', label: t('nav.about') },
]);

const form = reactive({
  // 进程级参数（改完需要重启）
  consolePath: '/_console',
  consolePort: 0,
  consoleEnabled: true,
  // 运行时
  defaultProxy: true,
  /** 错误率可信所需的最小样本数 */
  minErrorSamples: 20,
  /** 流量明细采样率 0~1（0=不采集，1=全量） */
  trafficLogSampleRate: 0.01,
  /** IP 封禁默认方式：drop=丢弃连接 / status403=返回 403 */
  bannedDefaultMethod: 'drop',
  /** 封禁范围：user=只封用户/设备（默认）/ userAndIp=连带封禁关联 IP */
  banScope: 'user',
  /** OTA 完整 URL（单输入框；后端拆成 base + sharecode 存储） */
  otaFullUrl: '',
  /** 历史两字段仅在 load 时回填到计算值，不再作为两个输入框展示 */
  otaBaseUrl: '',
  otaShareCode: '',
  /** 安全：管理 cookie 仅 HTTPS 传输（需部署在 TLS 之后） */
  cookieSecure: false,
  /** 安全：CORS 来源白名单（逗号分隔），空=任意 Origin */
  corsOrigins: '',
  /** 安全：可信代理白名单（逗号分隔 IP/CIDR），空=本机与私网 */
  trustedProxies: '',
  /** F10.20：WAF 豁免 IP（逗号分隔 IP/CIDR），管理员保护第二来源 */
  wafTrustedIps: '',
  /** G10：请求/响应体脱敏开关（默认关=明文落库） */
  maskSensitiveBody: false,
  /** v0.11.1：请求/响应头脱敏开关（默认关=authorization 原文落库，可据令牌追踪用户） */
  maskSensitiveHeaders: false,
  /** F11.3：上传大小上限（MB；后端按字节存储 1MB–80MB） */
  maxUploadMb: 2,
  /** v0.10.4：移动端长按拖拽门限（毫秒；40–600，独立保存、即时生效） */
  dragPressMs: DEFAULT_DRAG_PRESS_MS,
  /** RP++ 默认上游文件夹 / 未匹配站点规则 */
  defaultUpstreamFolder: '',
  unmatchedSiteRule: '',
  /** v1.0.1 控件尺寸档位（独立保存、即时生效） */
  uiDensity: DEFAULT_UI_DENSITY as UiDensity,
  /** v2.0.0：使用预览版 Rust engine 数据面（默认关闭） */
  usePreviewEngine: false,
  engineTier: 'nest',
});

/** RP++：可选的上游文件夹列表（文件管理里的文件夹） */
const upstreamFolders = ref<string[]>([]);
async function loadFolders(): Promise<void> {
  try {
    const dirs = await listManagedFolders();
    upstreamFolders.value = dirs.map((d) => d.name).filter(Boolean);
  } catch {
    upstreamFolders.value = [];
  }
}

const processSaving = ref(false);
const loading = ref(false);

let healthTimer: number | undefined;

const isHttps = computed(() => location.protocol === 'https:');
const origin = computed(() => location.origin);
const locales: Locale[] = ['zh', 'en'];

/** /health 报告的真实端口状态（该接口豁免 HMAC 签名，可直接 fetch） */
const health = reactive<{ httpsEnabled: boolean; httpsPort: number | null; httpPort: number | null }>({
  httpsEnabled: false,
  httpsPort: null,
  httpPort: null,
});

const httpsEntry = computed(() => {
  const host = location.hostname || 'localhost';
  return health.httpsPort ? `https://${host}${health.httpsPort === 443 ? '' : `:${health.httpsPort}`}` : '';
});

/* -------------------------------- v2.0.0 预览版引擎 -------------------------------- */
interface EngineStatusRow {
  enabled: boolean;
  binaryAvailable: boolean;
  binaryPath: string | null;
  processRunning: boolean;
  processPid: number | null;
  healthy: boolean;
  version: string | null;
  versionCode: number | null;
  ruleCount: number | null;
  upstream: string | null;
  stats: string | null;
  lastError: string | null;
  listenAddr: string;
  controlAddr: string;
  tier: string;
  activeTier: string;
  preview: boolean;
  switching: boolean;
  availableTiers: string[];
}
const engineStatus = ref<EngineStatusRow | null>(null);
/** 引擎档位选项（含展示名，取自 settingsExtra i18n） */
const engineTierOptions = computed(() => {
  const tiers = engineStatus.value?.availableTiers ?? ['rust-lite', 'rust-balanced', 'rust-full', 'nest'];
  return tiers.map((tier) => ({ label: ENGINE_TIER_LABELS[tier] || tier, value: tier }));
});
const upstreamFolderOptions = computed(() => upstreamFolders.value.map((f) => ({ label: f, value: f })));
const bannedMethodOptions = computed(() => [
  { label: t('traffic.banMethodDrop'), value: 'drop' },
  { label: t('traffic.banMethod403'), value: 'status403' },
]);
const banScopeOptions = computed(() => [
  { label: t('settingsExtra.banScopeUser'), value: 'user' },
  { label: t('settingsExtra.banScopeUserAndIp'), value: 'userAndIp' },
]);

/* 审计日志表格列定义 */
const auditColumns = computed<DataTableColumns<AuditLog>>(() => [
  {
    title: t('audit.time'),
    key: 'createdAt',
    minWidth: 150,
    render: (row) => h('span', { class: 'mono small' }, formatTime(row.createdAt)),
  },
  {
    title: t('audit.action'),
    key: 'action',
    minWidth: 150,
    render: (row) => h('span', { class: 'small', title: row.action }, auditActionText(row.action, row.detail, t)),
  },
  { title: t('audit.target'), key: 'target', minWidth: 140 },
  { title: t('audit.operator'), key: 'operator', minWidth: 110 },
  {
    title: t('audit.ip'),
    key: 'sourceIp',
    minWidth: 130,
    render: (row) => h('span', { class: 'mono small' }, row.sourceIp || '—'),
  },
  {
    title: t('audit.geo'),
    key: 'geo',
    minWidth: 130,
    render: (row) => h('span', { class: 'small muted' }, row.geo || '—'),
  },
  {
    title: t('audit.detail'),
    key: 'detail',
    minWidth: 200,
    render: (row) => h('span', { class: 'mono small ellipsis', title: row.detail }, row.detail),
  },
]);

const ENGINE_TIER_LABELS: Record<string, string> = {
  'rust-lite': 'Rust [Preview] Lite',
  'rust-balanced': 'Rust [Preview] Balanced',
  'rust-full': 'Rust [Preview] Full',
  nest: 'Nest [Production]',
};

/**
 * 引擎档位能力对照（与 packages/server/src/engine/engine-tiers.ts 的 `implemented` 对齐）。
 * 只展示"数据面真实能执行"的能力；标"回退"的项表示命中该配置时整股流量交回 NestJS 稳定内核，
 * 功能不缺失。真相源在后端 engine-tiers.ts，改动能力时须同步此表与 docs/engine-capabilities.md。
 */
interface TierCapRow { key: string; lite: string; balanced: string; full: string; nest: string }
const ENGINE_CAP_ROWS: TierCapRow[] = [
  { key: '规则动作 pass/deny/drop/mock/redirect', lite: '✓', balanced: '✓', full: '✓', nest: '✓' },
  { key: '站点路由 / WAF / 流量落库', lite: '回退', balanced: '✓', full: '✓', nest: '✓' },
  { key: '请求/响应头改写 + 确定性改写步骤', lite: '回退', balanced: '✓', full: '✓', nest: '✓' },
  { key: '请求体替换 / 响应体 jsonPath 改写', lite: '回退', balanced: '✓', full: '✓', nest: '✓' },
  { key: 'Workers 脚本 / 脚本步 op=script', lite: '回退', balanced: '回退', full: '回退', nest: '✓' },
  { key: 'Passthrough / 条件 DSL 完整语义', lite: '回退', balanced: '回退', full: '回退', nest: '✓' },
];
const engineBusy = ref(false);

/** 引擎统计快照（控制面 /stats）→ 设置页的紧凑指标行 */
const engineMetrics = computed(() => {
  const raw = engineStatus.value?.stats;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      counters?: {
        requests?: number;
        forwarded?: number;
        mocked?: number;
        dropped?: number;
        blocked?: number;
        errors?: number;
        bytes_in?: number;
        bytes_out?: number;
        latency_us_sum?: number;
        latency_count?: number;
        latency_p95_us?: number;
      };
    };
    const c = parsed.counters;
    if (!c) return null;
    return {
      requests: c.requests ?? 0,
      forwarded: c.forwarded ?? 0,
      blocked: (c.dropped ?? 0) + (c.blocked ?? 0),
      errors: c.errors ?? 0,
      p95Ms: (c.latency_p95_us ?? 0) / 1000,
      bytes: (c.bytes_in ?? 0) + (c.bytes_out ?? 0),
    };
  } catch {
    return null;
  }
});

function fmtEngineBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

async function loadEngineStatus(): Promise<void> {
  try {
    const data = await gql<{ engineStatus: EngineStatusRow }>(
      `query { engineStatus { enabled binaryAvailable binaryPath processRunning processPid healthy version versionCode ruleCount upstream stats lastError listenAddr controlAddr tier activeTier preview switching availableTiers } }`,
    );
    engineStatus.value = data.engineStatus;
  } catch {
    engineStatus.value = null;
  }
}

/** 手动重新下发规则/上游到 engine（规则变更后用） */
async function syncEngineRules(): Promise<void> {
  engineBusy.value = true;
  try {
    const res = await gql<{ syncEngineRules: { message: string | null } }>(
      `mutation { syncEngineRules { message } }`,
    );
    ElMessage.success(res.syncEngineRules.message ?? t('settingsExtra.engineRefresh'));
    await loadEngineStatus();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    engineBusy.value = false;
  }
}

/** 切换预览引擎：启停进程 + 同步规则，完成后回读配置与状态 */
async function togglePreviewEngine(on: boolean): Promise<void> {
  engineBusy.value = true;
  const prev = form.usePreviewEngine;
  form.usePreviewEngine = on;
  try {
    const res = await gql<{ setPreviewEngine: { enabled: boolean; healthy: boolean; rulesSynced: number; message: string | null } }>(
      `mutation($enabled: Boolean!) { setPreviewEngine(enabled: $enabled) { enabled healthy rulesSynced message } }`,
      { enabled: on },
    );
    const r = res.setPreviewEngine;
    if (on && !r.healthy && r.message) {
      ElMessage.warning(r.message);
    } else {
      ElMessage.success(on ? t('settingsExtra.previewEngineOn') : t('settingsExtra.previewEngineOff'));
    }
    await loadEngineStatus();
    await load();
  } catch (e) {
    form.usePreviewEngine = prev;
    ElMessage.error(e instanceof Error ? e.message : t('settingsExtra.engineSwitchFail'));
  } finally {
    engineBusy.value = false;
  }
}

/** v2.0.0-a3：切换引擎档位（含端口接管与失败回退） */
async function switchEngineTier(tier: string): Promise<void> {
  if (tier === engineStatus.value?.activeTier) return;
  engineBusy.value = true;
  form.engineTier = tier;
  try {
    const res = await gql<{ switchEngineTier: { enabled: boolean; healthy: boolean; message: string | null } }>(
      `mutation($tier: String!) { switchEngineTier(tier: $tier) { enabled healthy message } }`,
      { tier },
    );
    const r = res.switchEngineTier;
    if (r.message?.includes('回退')) ElMessage.warning(r.message);
    else ElMessage.success(r.message ?? t('settingsExtra.engineSwitchOk'));
    await loadEngineStatus();
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('settingsExtra.engineSwitchFail'));
  } finally {
    engineBusy.value = false;
  }
}

/** v2.0.0-a3：重开新手引导（清完成标记并重载，使 App.vue 的引导重新初始化） */
function replayOnboarding(): void {
  writeOnboardingDone(false);
  ElMessage.success(t('onboarding.replayDone'));
  window.setTimeout(() => window.location.reload(), 300);
}

async function loadHealth(): Promise<void> {
  try {
    const res = await fetch(withBase('/health'), { method: 'GET' });
    if (!res.ok) return;
    const data = (await res.json()) as { httpsEnabled?: boolean; httpsPort?: number | null; httpPort?: number | null };
    health.httpsEnabled = Boolean(data.httpsEnabled);
    health.httpsPort = typeof data.httpsPort === 'number' ? data.httpsPort : null;
    health.httpPort = typeof data.httpPort === 'number' ? data.httpPort : null;
  } catch {
    /* /health 不可用时保留默认值，不影响页面其余部分 */
  }
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{
      config: {
        consolePath: string;
        consolePort: number;
        consoleEnabled: boolean;
        defaultProxy: boolean;
        minErrorSamples: number;
        bannedDefaultMethod: string;
        banScope: string;
        otaBaseUrl: string;
        otaShareCode: string;
        otaFullUrl: string;
        cookieSecure: boolean;
        corsOrigins: string;
        trustedProxies: string;
        wafTrustedIps: string;
        maskSensitiveBody: boolean;
        maskSensitiveHeaders: boolean;
        maxUploadBytes: number;
        dragPressMs: number;
        trafficLogSampleRate: number;
        defaultUpstreamFolder: string;
        unmatchedSiteRule: string;
        uiDensity: string;
        usePreviewEngine: boolean;
        engineTier?: string;
      };
    }>(
      `query { config { consolePath consolePort consoleEnabled defaultProxy minErrorSamples trafficLogSampleRate bannedDefaultMethod banScope otaBaseUrl otaShareCode otaFullUrl cookieSecure corsOrigins trustedProxies wafTrustedIps maskSensitiveBody maskSensitiveHeaders maxUploadBytes dragPressMs defaultUpstreamFolder unmatchedSiteRule uiDensity usePreviewEngine engineTier } }`,
    );
    form.consolePath = data.config.consolePath;
    form.consolePort = data.config.consolePort;
    form.consoleEnabled = data.config.consoleEnabled;
    form.defaultProxy = data.config.defaultProxy;
    form.minErrorSamples = data.config.minErrorSamples ?? 20;
    form.trafficLogSampleRate = Math.min(1, Math.max(0, Number(data.config.trafficLogSampleRate ?? 0.01)));
    form.bannedDefaultMethod = data.config.bannedDefaultMethod === 'status403' ? 'status403' : 'drop';
    form.banScope = data.config.banScope === 'userAndIp' ? 'userAndIp' : 'user';
    // 单输入框回填：历史两字段由后端计算字段拼好，前端无需自己拼接
    form.otaFullUrl = data.config.otaFullUrl ?? '';
    form.otaBaseUrl = data.config.otaBaseUrl ?? '';
    form.otaShareCode = data.config.otaShareCode ?? '';
    form.cookieSecure = Boolean(data.config.cookieSecure);
    form.corsOrigins = data.config.corsOrigins ?? '';
    form.trustedProxies = data.config.trustedProxies ?? '';
    form.wafTrustedIps = data.config.wafTrustedIps ?? '';
    form.maskSensitiveBody = Boolean(data.config.maskSensitiveBody);
    form.maskSensitiveHeaders = Boolean(data.config.maskSensitiveHeaders);
    // F11.3：字节 → MB（设置页按 MB 输入）
    form.maxUploadMb = Math.max(1, Math.round((data.config.maxUploadBytes ?? 2097152) / 1048576));
    // v0.10.4：长按门限（毫秒），越界值由全局夹紧函数兜底
    form.dragPressMs = normalizeDragPressMs(data.config.dragPressMs);
    form.defaultUpstreamFolder = data.config.defaultUpstreamFolder ?? '';
    form.unmatchedSiteRule = data.config.unmatchedSiteRule ?? '';
    form.uiDensity = normalizeUiDensity(data.config.uiDensity);
    form.usePreviewEngine = Boolean(data.config.usePreviewEngine);
    form.engineTier = data.config.engineTier || 'nest';
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

/** 保存控制台隐身参数：写 .env 后进程退出，由 systemd 拉起 */
async function saveProcess(): Promise<void> {
  processSaving.value = true;
  try {
    const r = await gql<{ saveProcessConfig: string }>(
      `mutation($p: String, $port: Int, $e: Boolean) { saveProcessConfig(consolePath: $p, consolePort: $port, consoleEnabled: $e) }`,
      { p: form.consolePath, port: Number(form.consolePort) || 0, e: form.consoleEnabled },
    );
    if (r.saveProcessConfig === 'restarting') {
      ElMessage.success(t('settingsExtra.restarting'));
      // v0.10.1 修复：原来直接拿 form.consolePath 拼结尾斜杠，
      // 用户填 "admin"（不带前导 /）会得到 "admin/"，被浏览器当相对路径解析到
      // /_console/admin/ —— 改完前缀就再也打不开控制台。这里强制补前导斜杠。
      const raw = String(form.consolePath ?? '').trim() || '/_console';
      const next = (raw.startsWith('/') ? raw : `/${raw}`).replace(/\/+$/, '') + '/';
      setTimeout(() => {
        location.href = next;
      }, 8000);
    } else {
      ElMessage.success(t('common.saved'));
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    processSaving.value = false;
  }
}

/** 运行时开关（默认代理），立即生效 */
async function saveRuntime(): Promise<void> {
  try {
    await gql<{ saveRuntimeConfig: string }>(`mutation($d: Boolean) { saveRuntimeConfig(defaultProxy: $d) }`, {
      d: form.defaultProxy,
    });
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/** 错误率样本阈值：低于该值时概览显示「样本不足」，不再硬算百分比 */
async function saveSampleThreshold(): Promise<void> {
  const n = Math.round(Number(form.minErrorSamples));
  if (!Number.isFinite(n) || n < 1) {
    ElMessage.warning(t('settingsExtra.sampleInvalid'));
    return;
  }
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { minErrorSamples } }`,
      { input: { minErrorSamples: n } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/** 流量明细采样率：0=不采集明细，1=全量；引擎收到 config.changed 后热更新 */
async function saveSampleRate(): Promise<void> {
  const rate = Math.min(1, Math.max(0, Number(form.trafficLogSampleRate)));
  if (!Number.isFinite(rate)) {
    form.trafficLogSampleRate = 0.01;
    return;
  }
  form.trafficLogSampleRate = rate;
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { trafficLogSampleRate } }`,
      { input: { trafficLogSampleRate: rate } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/** v0.10.0 封禁范围：默认只封用户/设备，开启 userAndIp 才连带封关联 IP */
async function saveBanScope(): Promise<void> {
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { banScope } }`,
      { input: { banScope: form.banScope } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/** IP 封禁默认方式：全局兜底，封禁时可按 IP 覆盖 */
async function saveBannedMethod(): Promise<void> {
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { bannedDefaultMethod } }`,
      { input: { bannedDefaultMethod: form.bannedDefaultMethod } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/* ------------------------ v2.0.0-a5：OTA 权威源 + 延迟 ------------------------ */
const otaSources = ref<OtaSource[]>([]);
const otaSourcesLoading = ref(false);
const otaSwitching = ref('');
/** 当前选中的源：后端配置的 baseUrl 与某个预设一致时高亮 */
const activeOtaSourceId = computed(() => {
  const base = (form.otaBaseUrl ?? '').trim().replace(/\/+$/, '');
  return otaSources.value.find((s) => s.baseUrl.replace(/\/+$/, '') === base)?.id ?? '';
});

async function loadOtaSources(): Promise<void> {
  otaSourcesLoading.value = true;
  try {
    otaSources.value = await fetchOtaSources();
  } catch {
    otaSources.value = [];
  } finally {
    otaSourcesLoading.value = false;
  }
}

async function switchOtaSource(src: OtaSource): Promise<void> {
  if (!src.reachable || otaSwitching.value) return;
  otaSwitching.value = src.id;
  try {
    const saved = await updateOtaFullUrl(src.baseUrl);
    form.otaFullUrl = saved.otaFullUrl ?? '';
    form.otaBaseUrl = src.baseUrl;
    ElMessage.success(t('config.otaSourceSwitched', { name: src.label }));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('config.otaInvalid'));
  } finally {
    otaSwitching.value = '';
  }
}

/** 延迟文案：<0 不可达；否则 ms（<100 显示整数） */
function otaLatencyText(ms: number): string {
  if (ms < 0) return t('config.otaUnreachable');
  return `${ms} ms`;
}

/* ---------------------------- 配置加密导出 / 恢复 ---------------------------- */
const exportPassphrase = ref('');
const exporting = ref(false);
const importOpen = ref(false);

async function doExportConfig(): Promise<void> {
  if (exportPassphrase.value.length < 8) {
    ElMessage.warning(t('config.passphraseShort'));
    return;
  }
  exporting.value = true;
  try {
    const envelope = await exportConfig(exportPassphrase.value);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadText(`rpplus-config-${stamp}.json`, envelope);
    ElMessage.success(t('config.exportDone'));
    exportPassphrase.value = '';
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    exporting.value = false;
  }
}

/**
 * v0.10.3：完整备份（配置 + 业务表）。
 *
 * 历史问题：原来的「导出配置」只导出 24 个 AppConfig 字段，
 * 规则/规则组/会话/封禁/证书全部不在白名单 —— 恢复后规则全没了，
 * 用户却以为已经备份了整站。现在提供第二个入口，明确区分两种备份范围。
 */
const backupPassphrase = ref('');
const backingUp = ref(false);
const restoreOpen = ref(false);
const restorePayload = ref('');
const restorePreview = ref<Array<{ table: string; rows: number }>>([]);
const restoring = ref(false);

async function doExportBackup(): Promise<void> {
  if (backupPassphrase.value.length < 8) {
    ElMessage.warning(t('config.passphraseShort'));
    return;
  }
  backingUp.value = true;
  try {
    const envelope = await exportBackup(backupPassphrase.value);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadText(`rpplus-backup-${stamp}.json`, envelope);
    ElMessage.success(t('config.backupExportDone'));
    backupPassphrase.value = '';
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    backingUp.value = false;
  }
}

function pickRestoreFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    restorePayload.value = (await file.text()).trim();
    restorePreview.value = [];
    restoreOpen.value = true;
  };
  input.click();
}

async function doPreviewRestore(): Promise<void> {
  if (backupPassphrase.value.length < 8) {
    ElMessage.warning(t('config.passphraseShort'));
    return;
  }
  try {
    const res = await previewBackup(backupPassphrase.value, restorePayload.value);
    restorePreview.value = res.counts.filter((c) => c.rows > 0);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function doRestore(): Promise<void> {
  restoring.value = true;
  try {
    const res = await restoreBackup(backupPassphrase.value, restorePayload.value, true);
    ElMessage.success(t('config.restoreDone', { n: res.totalWritten }));
    restoreOpen.value = false;
    backupPassphrase.value = '';
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    restoring.value = false;
  }
}

async function onConfigImported(): Promise<void> {
  await load();
}

/**
 * v0.10.4：长按拖拽门限，独立保存（滑杆松手即写库）。
 *
 * 与 saveSecurity 分开的原因：安全项一次提交一整套，误调一个滑杆不该连带
 * 触发「仅 HTTPS」之类的校验；而门限是纯手感偏好，用户会反复试几档，
 * 必须「松手即生效」而不是「改完再点保存」。
 * 写入成功后同步全局镜像，规则页下一次长按就用新门限，无需刷新。
 */
async function saveDragPressMs(value: number | number[]): Promise<void> {
  const raw = Array.isArray(value) ? Number(value[0]) : Number(value);
  const next = normalizeDragPressMs(raw);
  // 夹紧后可能与滑杆位置不一致（脏值），先回填避免界面与生效值不符
  form.dragPressMs = next;
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { dragPressMs } }`,
      { input: { dragPressMs: next } },
    );
    setDragPressMs(next);
    ElMessage.success(t('settingsExtra.dragPressSaved', { ms: next }));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    // 失败回读真实值，避免界面停留在「看起来已保存」的假象
    await load();
    setDragPressMs(form.dragPressMs);
  }
}

/**
 * v1.0.1：控件尺寸档位。改完立刻生效（写 html[data-density]），再落库；
 * 落库失败要回读真实值并把 DOM 属性也退回去，否则界面与实际配置不一致。
 */
const DENSITY_HINT: Record<UiDensity, string> = {
  compact: 'settingsExtra.densityCompactHint',
  cozy: 'settingsExtra.densityCozyHint',
  large: 'settingsExtra.densityLargeHint',
};

async function setDensity(next: UiDensity): Promise<void> {
  const prev = form.uiDensity;
  form.uiDensity = next;
  setUiDensity(next);
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { uiDensity } }`,
      { input: { uiDensity: next } },
    );
    ElMessage.success(t('settingsExtra.densitySaved'));
  } catch (e) {
    form.uiDensity = prev;
    setUiDensity(prev);
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

/** RP++ 网络：保存默认上游文件夹 */
async function saveDefaultUpstreamFolder(): Promise<void> {
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { defaultUpstreamFolder } }`,
      { input: { defaultUpstreamFolder: form.defaultUpstreamFolder } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await load();
  }
}

/** RP++ 网络：保存未匹配站点规则（JSON 校验） */
async function saveUnmatchedSiteRule(): Promise<void> {
  const raw = String(form.unmatchedSiteRule ?? '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        ElMessage.warning(t('rp.unmatchedSiteRuleInvalid'));
        return;
      }
    } catch {
      ElMessage.warning(t('rp.unmatchedSiteRuleInvalid'));
      return;
    }
  }
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { unmatchedSiteRule } }`,
      { input: { unmatchedSiteRule: raw } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await load();
  }
}

/** 安全加固三项 + F10.18 响应体打码 + F11.3 上传大小上限，均为运行时热生效 */
async function saveSecurity(): Promise<void> {
  // 用 HTTPS 打开页面才允许开 secure cookie：否则浏览器会拒绝写入，下一次登录直接失败
  if (form.cookieSecure && !isHttps.value) {
    ElMessage.warning(t('settingsExtra.secureRequiresHttps'));
    form.cookieSecure = false;
    return;
  }
  const maxUploadMb = Math.round(Number(form.maxUploadMb));
  if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 80) {
    ElMessage.warning(t('settingsExtra.maxUploadInvalid'));
    return;
  }
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { cookieSecure corsOrigins trustedProxies wafTrustedIps maskSensitiveBody maskSensitiveHeaders maxUploadBytes } }`,
      {
        input: {
          cookieSecure: form.cookieSecure,
          corsOrigins: form.corsOrigins,
          trustedProxies: form.trustedProxies,
          wafTrustedIps: form.wafTrustedIps,
          maskSensitiveBody: form.maskSensitiveBody,
          maskSensitiveHeaders: form.maskSensitiveHeaders,
          maxUploadBytes: maxUploadMb * 1048576,
        },
      },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    // 后端规范化失败时回填真实值，避免界面显示与生效配置不一致
    await load();
  }
}

const activeAccent = computed(() => theme.accentColor);

onMounted(() => {
  void load();
  void loadHealth();
  void loadFolders();
  void loadEngineStatus();
  void loadOtaSources();
  void loadUnderAttack();
});
onUnmounted(() => window.clearInterval(healthTimer));

// ---------------------------------------------------------------- v0.11.1 API 密钥
interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  enabled: boolean;
  note?: string | null;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  expired: boolean;
}
interface ApiScopeRow {
  id: string;
  label: string;
  hint: string;
  group: string;
}

const apiKeys = ref<ApiKeyRow[]>([]);
const apiScopes = ref<ApiScopeRow[]>([]);
const apiKeyLoading = ref(false);
const keyDialog = ref(false);
const keyBusy = ref(false);
/** 新建后完整密钥只显示一次 */
const createdKey = ref('');
const newKey = reactive({ name: '', scopes: [] as string[], days: 0 });
/** v0.11.6：null=新建；否则为正在改权限的密钥 id */
const editingKeyId = ref<string | null>(null);
/** 勾选框里没有的通配权限（`traffic:*` / `*`），手工添加 */
const customScope = ref('');

/** 已在勾选清单之外、只能靠手工填的权限位 */
const WILDCARD_RE = /^(\*|[a-z][a-z0-9]*:\*)$/;
const wildcardScopes = computed(() => newKey.scopes.filter((id) => WILDCARD_RE.test(id)));
const catalogIds = computed(() => new Set(apiScopes.value.map((s) => s.id)));
const extraScopes = computed(() => newKey.scopes.filter((id) => !catalogIds.value.has(id) && !WILDCARD_RE.test(id)));

function addCustomScope(): void {
  const v = customScope.value.trim();
  if (!v) return;
  if (!newKey.scopes.includes(v)) newKey.scopes = [...newKey.scopes, v];
  customScope.value = '';
}
function removeCustomScope(id: string): void {
  newKey.scopes = newKey.scopes.filter((s) => s !== id);
}

const API_KEY_FIELDS = `id name prefix scopes enabled note lastUsedAt expiresAt createdAt expired`;

/**
 * 权限按组渲染成矩阵：19 个权限位平铺成一列勾选框没法看，
 * 按资源分组后每组一行，组内可整组勾选。
 */
const SCOPE_GROUP_ORDER = ['sessions', 'traffic', 'rules', 'security', 'gateway', 'system', 'policy'];

const scopeGroups = computed(() => {
  const map = new Map<string, ApiScopeRow[]>();
  for (const sc of apiScopes.value) {
    const list = map.get(sc.group) ?? [];
    list.push(sc);
    map.set(sc.group, list);
  }
  const ordered = SCOPE_GROUP_ORDER.filter((g) => map.has(g)).map((g) => [g, map.get(g)!] as const);
  const rest = [...map.entries()].filter(([g]) => !SCOPE_GROUP_ORDER.includes(g));
  return [...ordered, ...rest].map(([group, items]) => ({
    group,
    label: t(`settingsExtra.scopeGroup_${group}`),
    items,
    ids: items.map((i) => i.id),
  }));
});

/** 某组是否全选 / 半选，用于组标题上的「全选」勾选框 */
function groupChecked(ids: string[]): boolean {
  return ids.length > 0 && ids.every((id) => newKey.scopes.includes(id));
}
function groupIndeterminate(ids: string[]): boolean {
  const hit = ids.filter((id) => newKey.scopes.includes(id)).length;
  return hit > 0 && hit < ids.length;
}
function toggleGroup(ids: string[], on: boolean): void {
  const set = new Set(newKey.scopes);
  for (const id of ids) {
    if (on) set.add(id);
    else set.delete(id);
  }
  newKey.scopes = [...set];
}
/** 单项 scope 勾选（替代 el-checkbox-group 的双向绑定） */
function toggleScope(id: string, on: boolean): void {
  const set = new Set(newKey.scopes);
  if (on) set.add(id);
  else set.delete(id);
  newKey.scopes = [...set];
}

async function loadApiKeys(): Promise<void> {
  apiKeyLoading.value = true;
  try {
    const data = await gql<{ apiKeys: ApiKeyRow[]; apiScopes: ApiScopeRow[] }>(
      `query { apiKeys { ${API_KEY_FIELDS} } apiScopes { id label hint group } }`,
    );
    apiKeys.value = data.apiKeys ?? [];
    apiScopes.value = data.apiScopes ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    apiKeyLoading.value = false;
  }
}

function openKeyDialog(): void {
  editingKeyId.value = null;
  newKey.name = '';
  newKey.scopes = ['sessions:read'];
  newKey.days = 0;
  createdKey.value = '';
  keyDialog.value = true;
}

/** v0.11.6：改已有密钥的权限（以前只能删了重建，调用方要换钥匙） */
function openScopesDialog(row: ApiKeyRow): void {
  editingKeyId.value = row.id;
  newKey.name = row.name;
  newKey.scopes = [...row.scopes];
  newKey.days = 0;
  createdKey.value = '';
  keyDialog.value = true;
}

async function createKey(): Promise<void> {
  if (!newKey.name.trim()) {
    ElMessage.warning('请填写密钥名称');
    return;
  }
  if (newKey.scopes.length === 0) {
    ElMessage.warning('至少选择一个权限');
    return;
  }
  keyBusy.value = true;
  try {
    const data = await gql<{ createApiKey: { key: string } }>(
      `mutation($input: CreateApiKeyInput!) { createApiKey(input: $input) { key } }`,
      {
        input: {
          name: newKey.name.trim(),
          scopes: newKey.scopes,
          expiresInDays: newKey.days > 0 ? newKey.days : null,
        },
      },
    );
    createdKey.value = data.createApiKey.key;
    await loadApiKeys();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    keyBusy.value = false;
  }
}

async function saveScopes(): Promise<void> {
  if (!editingKeyId.value) return;
  if (newKey.scopes.length === 0) {
    ElMessage.warning('至少选择一个权限');
    return;
  }
  keyBusy.value = true;
  try {
    await gql(
      `mutation($id: ID!, $scopes: [String!]!) { setApiKeyScopes(id: $id, scopes: $scopes) { id scopes } }`,
      { id: editingKeyId.value, scopes: newKey.scopes },
    );
    ElMessage.success(t('common.saved'));
    keyDialog.value = false;
    await loadApiKeys();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    keyBusy.value = false;
  }
}

async function copyCreatedKey(): Promise<void> {
  try {
    await navigator.clipboard.writeText(createdKey.value);
    ElMessage.success('已复制');
  } catch {
    ElMessage.warning('复制失败，请手动选中复制');
  }
}

async function toggleKey(row: ApiKeyRow, enabled: boolean): Promise<void> {
  try {
    await gql(
      `mutation($id: ID!, $enabled: Boolean!) { setApiKeyEnabled(id: $id, enabled: $enabled) { id enabled } }`,
      { id: row.id, enabled },
    );
    row.enabled = enabled;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await loadApiKeys();
  }
}

async function revokeKey(row: ApiKeyRow): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除后使用该密钥的调用方会立即失效：${row.name}`, '删除 API 密钥', {
      type: 'warning',
    });
  } catch {
    return;
  }
  try {
    await gql(`mutation($id: ID!) { revokeApiKey(id: $id) }`, { id: row.id });
    ElMessage.success('已删除');
    await loadApiKeys();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

function scopeLabel(id: string): string {
  return apiScopes.value.find((s) => s.id === id)?.label ?? id;
}

/**
 * 列表里的权限摘要：19 个权限位全列出来会把行撑成三行，
 * 这里只列前 4 个标签，剩下的折叠成「+N」。
 */
function scopeSummary(scopes: string[]): string {
  const shown = scopes.slice(0, 4).map(scopeLabel).join(' / ');
  return scopes.length > 4 ? `${shown} +${scopes.length - 4}` : shown;
}

onMounted(() => {
  void loadApiKeys();
});

</script>

<template>
  <div>
    <PageHeader :title="t('settings.title')">
      <template #actions>
        <span v-if="loading" class="mono muted">{{ t('common.loading') }}</span>
      </template>
    </PageHeader>

    <!-- v1.0.1：会话 / IP 身份 / 文件管理 三个快捷链接已迁到「更多功能」页。
         设置页只留配置项，不再兼任功能入口——这些链接挂在设置标题下会被误读成设置分类。 -->

    <div class="layout">
      <!-- 分类：桌面左侧固定，移动端横向 chip -->
      <aside class="cats">
        <button
          v-for="c in categories"
          :key="c.id"
          class="cat"
          :class="{ on: cat === c.id }"
          type="button"
          @click="cat = c.id"
        >
          {{ c.label }}
        </button>
      </aside>

      <div class="panes">
        <!-- ============ 外观（F11.2：界面语言 / 主题归入本组） ============ -->
        <section v-show="cat === 'appearance'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catAppearance') }}</h2>

          <div class="group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settings.language') }}</div>
              </div>
              <div class="seg">
                <button v-for="l in locales" :key="l" :class="{ on: locale === l }" @click="setLocale(l)">
                  {{ l === 'zh' ? t('common.langZh') : t('common.langEn') }}
                </button>
              </div>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.theme') }}</div>
                <div class="row-hint">{{ t('settingsExtra.modeHint') }}</div>
              </div>
              <div class="seg">
                <button :class="{ on: theme.mode === 'light' }" @click="theme.set('light')">{{ t('theme.light') }}</button>
                <button :class="{ on: theme.mode === 'dark' }" @click="theme.set('dark')">{{ t('theme.dark') }}</button>
              </div>
            </div>

            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.accent') }}</div>
                <div class="row-hint">{{ t('settingsExtra.accentHint') }}</div>
              </div>
              <div class="swatches">
                <button
                  v-for="a in ACCENTS"
                  :key="a.name"
                  class="swatch"
                  :class="{ on: activeAccent.toLowerCase() === (theme.mode === 'dark' ? a.dark : a.light).toLowerCase() }"
                  :style="{ background: theme.mode === 'dark' ? a.dark : a.light }"
                  :title="a.name"
                  type="button"
                  @click="theme.setAccent(theme.mode === 'dark' ? a.dark : a.light)"
                ></button>
                <label class="swatch swatch--custom" :title="t('settingsExtra.accentCustom')">
                  <input type="color" :value="activeAccent" @input="theme.setAccent(($event.target as HTMLInputElement).value)" />
                  <span>+</span>
                </label>
                <button class="swatch swatch--reset" type="button" @click="theme.setAccent('')">
                  {{ t('settingsExtra.accentAuto') }}
                </button>
              </div>
            </div>

            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.oled') }}</div>
                <div class="row-hint">{{ t('settingsExtra.oledHint') }}</div>
              </div>
              <NSwitch :value="theme.oled" @update:value="(v: boolean) => theme.setOled(v)" />
            </div>

            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.tabbar') }}</div>
                <div class="row-hint">{{ t('settingsExtra.tabbarHint') }}</div>
              </div>
              <div class="seg">
                <button :class="{ on: theme.tabbar === 'float' }" @click="theme.setTabbar('float')">
                  {{ t('settingsExtra.tabbarFloat') }}
                </button>
                <button :class="{ on: theme.tabbar === 'auto' }" @click="theme.setTabbar('auto')">
                  {{ t('settingsExtra.tabbarAuto') }}
                </button>
                <button :class="{ on: theme.tabbar === 'hidden' }" @click="theme.setTabbar('hidden')">
                  {{ t('settingsExtra.tabbarHidden') }}
                </button>
              </div>
            </div>

            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.silentRefresh') }}</div>
                <div class="row-hint">{{ t('settingsExtra.silentRefreshHint') }}</div>
              </div>
              <NSwitch :value="silentRefresh" @update:value="(v: boolean) => setSilentRefresh(v)" />
            </div>

            <!-- v0.10.4：长按拖拽门限可调（移动端排序手感） -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.dragPressMs') }}</div>
                <div class="row-hint">{{ t('settingsExtra.dragPressMsHint') }}</div>
              </div>
              <div class="slider-row">
                <NSlider
                  v-model:value="form.dragPressMs"
                  :min="40"
                  :max="600"
                  :step="10"
                  :marks="{ 120: '120', 300: '300' }"
                  class="slider-row__bar"
                  @update:value="saveDragPressMs"
                />
                <span class="slider-row__val mono">{{ form.dragPressMs }} ms</span>
              </div>
              <p class="foot-hint">{{ t('settingsExtra.dragPressMsFeel') }}</p>
            </div>

            <!-- v1.0.1：控件尺寸档位。全站按钮 / 输入框 / 下拉的高度都读这套令牌，
                 改这里等于一次性把全站控件调齐，不再各处写死像素。 -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.density') }}</div>
                <div class="row-hint">{{ t('settingsExtra.densityHint') }}</div>
              </div>
              <div class="density-picker">
                <button
                  v-for="d in UI_DENSITIES"
                  :key="d"
                  type="button"
                  class="density-card"
                  :class="{ on: form.uiDensity === d }"
                  @click="setDensity(d)"
                >
                  <span class="density-preview" :class="`density-preview--${d}`" aria-hidden="true">
                    <span class="dp-input"></span>
                    <span class="dp-btn"></span>
                  </span>
                  <span class="density-name">{{ t(`settingsExtra.density_${d}`) }}</span>
                  <span class="density-hint">{{ t(DENSITY_HINT[d]) }}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- ============ 控制台 ============ -->
        <section v-show="cat === 'console'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catConsole') }}</h2>
          <div class="group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.consolePath') }}</div>
                <div class="row-hint">{{ t('settingsExtra.consolePathHint') }}</div>
              </div>
              <NInput v-model:value="form.consolePath" class="mono ctl ctl--md" placeholder="/_console" />
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.consolePort') }}</div>
                <div class="row-hint">{{ t('settingsExtra.consolePortHint') }}</div>
              </div>
              <NInputNumber v-model:value="form.consolePort" class="ctl ctl--sm" />
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.consoleEnabled') }}</div>
                <div class="row-hint">{{ t('settingsExtra.consoleEnabledHint') }}</div>
              </div>
              <NSwitch v-model:value="form.consoleEnabled" />
            </div>
          </div>
          <p class="foot-hint">{{ t('settingsExtra.restartHint') }}</p>
          <div class="pane-actions">
            <button class="btn btn--primary" :disabled="processSaving" @click="saveProcess">
              {{ processSaving ? t('common.loading') : t('common.save') }}
            </button>
          </div>
        </section>

        <!-- ============ 网络与 HTTPS ============ -->
        <section v-show="cat === 'network'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catNetwork') }}</h2>

          <h3 class="subhead">{{ t('settingsExtra.netSubEngine') }}</h3>
          <!-- ============ v2.0.0 预览版引擎 ============ -->
          <div class="group engine-group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">
                  {{ t('settingsExtra.previewEngine') }}
                  <span class="pill" :class="form.usePreviewEngine ? 'pill--warn' : 'pill--muted'">
                    {{ form.usePreviewEngine ? t('settingsExtra.previewEngineOn') : t('settingsExtra.previewEngineOff') }}
                  </span>
                </div>
                <div class="row-hint">{{ t('settingsExtra.previewEngineHint') }}</div>
              </div>
              <NSwitch
                :value="form.usePreviewEngine"
                :loading="engineBusy"
                :disabled="engineBusy"
                @update:value="(v: boolean) => togglePreviewEngine(v)"
              />
            </div>
            <!-- v2.0.0-a3：引擎档位选择（切换失败自动回退上一个可用档位） -->
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">
                  {{ t('settingsExtra.engineTier') }}
                  <span v-if="engineStatus" class="pill" :class="engineStatus.preview ? 'pill--warn' : 'pill--ok'">
                    {{ ENGINE_TIER_LABELS[engineStatus.activeTier] || engineStatus.activeTier }}
                  </span>
                </div>
                <div class="row-hint">{{ t('settingsExtra.engineTierHint') }}</div>
              </div>
              <NSelect
                :value="form.engineTier"
                :disabled="engineBusy"
                size="small"
                style="width: 220px"
                :options="engineTierOptions"
                @update:value="(v: string) => switchEngineTier(v)"
              />
            </div>
            <div class="engine-detail" v-if="engineStatus">
              <div class="engine-detail__head">
                <span class="row-label">{{ t('settingsExtra.engineStatus') }}</span>
                <div class="engine-detail__actions">
                  <button v-if="engineStatus.healthy" class="btn btn--sm" :disabled="engineBusy" @click="syncEngineRules">
                    {{ t('settingsExtra.engineSyncRules') }}
                  </button>
                  <button class="btn btn--sm" :disabled="engineBusy" @click="loadEngineStatus">
                    {{ t('settingsExtra.engineRefresh') }}
                  </button>
                </div>
              </div>
              <div class="engine-grid">
                <div class="engine-cell">
                  <span class="engine-cell__k">{{ t('settingsExtra.engineStatus') }}</span>
                  <span class="engine-cell__v">
                    <span class="pill" :class="engineStatus.healthy ? 'pill--ok' : 'pill--muted'">
                      {{ engineStatus.healthy ? t('settingsExtra.engineHealthy') : t('settingsExtra.engineUnhealthy') }}
                    </span>
                    <span class="pill" :class="engineStatus.processRunning ? 'pill--ok' : 'pill--muted'">
                      {{ engineStatus.processRunning ? t('settingsExtra.engineRunning') : t('settingsExtra.engineStopped') }}
                    </span>
                  </span>
                </div>
                <div class="engine-cell" v-if="engineStatus.version">
                  <span class="engine-cell__k">{{ t('settingsExtra.engineVersion') }}</span>
                  <span class="engine-cell__v mono">{{ engineStatus.version }} ({{ engineStatus.versionCode }})</span>
                </div>
                <div class="engine-cell">
                  <span class="engine-cell__k">{{ t('settingsExtra.engineRules') }}</span>
                  <span class="engine-cell__v mono">{{ engineStatus.ruleCount ?? '—' }}</span>
                </div>
                <div class="engine-cell">
                  <span class="engine-cell__k">{{ t('settingsExtra.engineListen') }}</span>
                  <span class="engine-cell__v mono">{{ engineStatus.listenAddr }}</span>
                </div>
                <div class="engine-cell" v-if="engineStatus.processPid">
                  <span class="engine-cell__k">{{ t('settingsExtra.enginePid') }}</span>
                  <span class="engine-cell__v mono">{{ engineStatus.processPid }}</span>
                </div>
                <div class="engine-cell" v-if="engineStatus.upstream">
                  <span class="engine-cell__k">{{ t('rp.defaultUpstreamFolder') }}</span>
                  <span class="engine-cell__v mono ellipsis" :title="engineStatus.upstream">{{ engineStatus.upstream }}</span>
                </div>
                <template v-if="engineMetrics">
                  <div class="engine-cell">
                    <span class="engine-cell__k">{{ t('settingsExtra.engineRequests') }}</span>
                    <span class="engine-cell__v mono">{{ engineMetrics.requests }}</span>
                  </div>
                  <div class="engine-cell">
                    <span class="engine-cell__k">{{ t('settingsExtra.engineForwarded') }}</span>
                    <span class="engine-cell__v mono">{{ engineMetrics.forwarded }}</span>
                  </div>
                  <div class="engine-cell">
                    <span class="engine-cell__k">{{ t('settingsExtra.engineBlocked') }}</span>
                    <span class="engine-cell__v mono">{{ engineMetrics.blocked }}</span>
                  </div>
                  <div class="engine-cell">
                    <span class="engine-cell__k">{{ t('settingsExtra.engineP95') }}</span>
                    <span class="engine-cell__v mono">{{ engineMetrics.p95Ms.toFixed(2) }} ms</span>
                  </div>
                  <div class="engine-cell">
                    <span class="engine-cell__k">{{ t('settingsExtra.engineTraffic') }}</span>
                    <span class="engine-cell__v mono">{{ fmtEngineBytes(engineMetrics.bytes) }}</span>
                  </div>
                </template>
              </div>
              <p class="foot-hint warn mt0" v-if="engineStatus.lastError">
                {{ t('settingsExtra.engineLastError') }}: {{ engineStatus.lastError }}
              </p>
              <p class="foot-hint warn mt0" v-else-if="!engineStatus.binaryAvailable">
                {{ t('settingsExtra.engineBinaryMissing') }}
              </p>
            </div>
            <details class="engine-caps">
              <summary>{{ t('settingsExtra.engineCapsTitle') }}</summary>
              <div class="engine-caps__hint">{{ t('settingsExtra.engineCapsHint') }}</div>
              <div class="engine-caps__scroll">
                <table class="engine-caps__table">
                  <thead>
                    <tr>
                      <th>{{ t('settingsExtra.engineCapName') }}</th>
                      <th>Lite</th>
                      <th>Balanced</th>
                      <th>Full</th>
                      <th>Nest</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in ENGINE_CAP_ROWS" :key="row.key">
                      <td class="mono">{{ row.key }}</td>
                      <td :class="row.lite === '✓' ? 'cap-yes' : 'cap-fallback'">{{ row.lite }}</td>
                      <td :class="row.balanced === '✓' ? 'cap-yes' : 'cap-fallback'">{{ row.balanced }}</td>
                      <td :class="row.full === '✓' ? 'cap-yes' : 'cap-fallback'">{{ row.full }}</td>
                      <td :class="row.nest === '✓' ? 'cap-yes' : 'cap-fallback'">{{ row.nest }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div class="engine-caps__legend">
                <span class="cap-yes">✓ {{ t('settingsExtra.engineCapYes') }}</span>
                <span class="cap-fallback">{{ t('settingsExtra.engineCapFallback') }}</span>
              </div>
            </details>
            <p class="foot-hint warn">{{ t('settingsExtra.previewEngineWarn') }}</p>
          </div>

          <h3 class="subhead">{{ t('settingsExtra.netSubProxy') }}</h3>
          <div class="group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.defaultProxy') }}</div>
                <div class="row-hint">{{ t('settingsExtra.defaultProxyHint') }}</div>
              </div>
              <NSwitch v-model:value="form.defaultProxy" @update:value="saveRuntime" />
            </div>
            <!-- RP++：默认上游文件夹（替代 env 默认上游，可在此修改） -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('rp.defaultUpstreamFolder') }}</div>
                <div class="row-hint">{{ t('rp.defaultUpstreamFolderHint') }}</div>
              </div>
              <div class="ota-row">
                <NSelect
                  v-model:value="form.defaultUpstreamFolder"
                  filterable
                  tag
                  clearable
                  :options="upstreamFolderOptions"
                  :placeholder="t('rp.defaultUpstreamFolderPlaceholder')"
                />
                <button class="btn btn--sm btn--primary" @click="saveDefaultUpstreamFolder">{{ t('common.save') }}</button>
              </div>
            </div>
            <!-- RP++：未匹配站点规则（可编辑 JSON） -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('rp.unmatchedSiteRule') }}</div>
                <div class="row-hint">{{ t('rp.unmatchedSiteRuleHint') }}</div>
              </div>
              <NInput
                v-model:value="form.unmatchedSiteRule"
                type="textarea"
                :rows="4"
                class="mono"
                :placeholder="t('rp.unmatchedSiteRulePlaceholder')"
              />
              <div class="ota-row" style="margin-top: 8px">
                <button class="btn btn--sm btn--primary" @click="saveUnmatchedSiteRule">{{ t('common.save') }}</button>
              </div>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.minErrorSamples') }}</div>
                <div class="row-hint">{{ t('settingsExtra.minErrorSamplesHint') }}</div>
              </div>
              <div class="ctl ctl--sm">
                <NInput-number
                  v-model:value="form.minErrorSamples"
                  :min="1"
                  :max="100000"
                  :show-button="false"
                  @update:value="saveSampleThreshold"
                />
              </div>
            </div>
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.trafficSampleRate') }}</div>
                <div class="row-hint">{{ t('settingsExtra.trafficSampleRateHint') }}</div>
              </div>
              <div class="slider-row">
                <NSlider
                  v-model:value="form.trafficLogSampleRate"
                  :min="0"
                  :max="1"
                  :step="0.01"
                  :marks="{ 0: '0%', 0.01: '1%', 0.1: '10%', 1: '100%' }"
                  class="slider-row__bar"
                  @update:value="saveSampleRate"
                />
                <span class="slider-row__val mono">{{ Math.round(form.trafficLogSampleRate * 100) }}%</span>
              </div>
              <p class="foot-hint">{{ t('settingsExtra.trafficSampleRateFeel') }}</p>
            </div>
            <h3 class="subhead">{{ t('settingsExtra.netSubUpdate') }}</h3>
            <!-- v2.0.0-a5：OTA 权威源（GitHub + 国内加速站）+ 实时延迟 -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('config.otaSourcesTitle') }}</div>
                <div class="row-hint">{{ t('config.otaSourcesHint') }}</div>
              </div>
              <div class="ota-source-list">
                <button
                  v-for="src in otaSources"
                  :key="src.id"
                  type="button"
                  class="ota-source-card"
                  :class="{ 'is-active': activeOtaSourceId === src.id, 'is-down': !src.reachable }"
                  :disabled="!src.reachable || !!otaSwitching"
                  @click="switchOtaSource(src)"
                >
                  <span class="os-name">
                    {{ src.label }}
                    <span v-if="src.accelerated" class="pill pill--sm">{{ t('config.otaAccelerated') }}</span>
                    <span v-if="activeOtaSourceId === src.id" class="pill pill--sm pill--ok">{{ t('config.otaCurrent') }}</span>
                  </span>
                  <span class="os-latency" :class="{ 'os-latency--bad': !src.reachable }">
                    {{ otaSwitching === src.id ? t('common.loading') : otaLatencyText(src.latencyMs) }}
                  </span>
                </button>
                <div v-if="otaSourcesLoading && !otaSources.length" class="hint">{{ t('common.loading') }}</div>
                <div v-else-if="!otaSources.length" class="hint">{{ t('config.otaSourcesEmpty') }}</div>
              </div>
              <!-- v2.0.0-a11：关闭手动填写 OTA 源通道，只允许从上方权威预设源一键切换，
                   杜绝用户手填任意地址（即便后端有白名单，也不再暴露输入面）。 -->
              <div class="row-hint ota-locked-hint">{{ t('config.otaCustomDisabledHint') }}</div>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settings.currentOrigin') }}</div>
                <div class="row-hint">{{ isHttps ? t('settings.tlsOn') : t('settings.tlsOff') }}</div>
              </div>
              <span class="mono val">{{ origin }}</span>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.httpPort') }}</div>
              </div>
              <span class="mono val">{{ health.httpPort ?? '—' }}</span>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settings.httpsPort') }}</div>
                <div class="row-hint">{{ health.httpsEnabled ? t('settingsExtra.autoCertHint') : t('settings.tlsHintOff') }}</div>
              </div>
              <span class="mono val" :class="{ muted: !health.httpsPort }">{{ health.httpsPort ?? t('settings.disabled') }}</span>
            </div>
          </div>
          <p v-if="!isHttps && health.httpsEnabled" class="foot-hint warn">
            {{ t('settings.tlsWarn', { port: health.httpsPort ?? '' }) }}
            <span class="mono">{{ httpsEntry }}</span>
          </p>
        </section>

        <!-- ============ 安全 ============ -->
        <section v-show="cat === 'security'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catSecurity') }}</h2>

          <!-- Under Attack 应急模式：遭遇 CC/扫射时一键开启全局每 IP 限流，热生效 -->
          <div class="group under-attack-group" :class="{ 'under-attack-group--on': underAttack?.enabled }">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('underAttack.title') }}</div>
                <div class="row-hint">{{ t('underAttack.hint') }}</div>
                <div v-if="underAttack?.enabled" class="row-hint under-attack-stat">
                  {{ t('underAttack.stat', { blocked: underAttack.blockedTotal, ips: underAttack.limitedIps, rpm: underAttack.rpm }) }}
                </div>
              </div>
              <NSwitch
                :value="underAttack?.enabled ?? false"
                :disabled="underAttackBusy || !underAttack"
                :loading="underAttackBusy"
                @update:value="toggleUnderAttack"
              />
            </div>
            <p class="foot-hint under-attack-foot">{{ t('underAttack.restartHint') }}</p>
          </div>

          <div class="group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">HMAC-SHA256</div>
                <div class="row-hint">x-timestamp · x-nonce · x-signature</div>
              </div>
              <span class="pill pill--ok">{{ t('settings.enabled') }}</span>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settings.signKeyStorage') }}</div>
              </div>
            </div>
          </div>
          <p class="foot-hint">{{ t('settings.hmacHint') }}</p>

          <!-- v0.10.0 G10：脱敏改为可选开关（默认关=请求/响应体明文落库，可完整查看与复制）；请求/响应头始终打码 -->
          <div class="group security-group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.maskSensitiveBody') }}</div>
                <div class="row-hint">{{ t('settingsExtra.maskSensitiveBodyHint') }}</div>
              </div>
              <NSwitch v-model:value="form.maskSensitiveBody" />
            </div>
            <!-- v0.11.1：头脱敏独立开关（默认关）。关闭后 authorization 原文落库，才能按令牌追踪用户 -->
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">请求头脱敏（authorization / cookie）</div>
                <div class="row-hint">关闭=头原文落库，可按 Authorization 令牌追踪用户；开启=一律显示 ***（关闭后不再能按令牌识别用户）</div>
              </div>
              <NSwitch v-model:value="form.maskSensitiveHeaders" />
            </div>
            <!-- F11.3：上传大小上限（文件管理 413 引导直达这里） -->
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.maxUpload') }}</div>
                <div class="row-hint">{{ t('settingsExtra.maxUploadHint') }}</div>
              </div>
              <div class="ctl ctl--sm">
                <NInput-number
                  v-model:value="form.maxUploadMb"
                  :min="1"
                  :max="80"
                  :show-button="false"
                />
              </div>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.cookieSecure') }}</div>
                <div class="row-hint">{{ t('settingsExtra.cookieSecureHint') }}</div>
              </div>
              <NSwitch v-model:value="form.cookieSecure" />
            </div>
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.corsOrigins') }}</div>
                <div class="row-hint">{{ t('settingsExtra.corsOriginsHint') }}</div>
              </div>
              <NInput
                v-model:value="form.corsOrigins"
                class="mono"
                :placeholder="t('settingsExtra.corsOriginsPlaceholder')"
                clearable
              />
            </div>
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.trustedProxies') }}</div>
                <div class="row-hint">{{ t('settingsExtra.trustedProxiesHint') }}</div>
              </div>
              <NInput
                v-model:value="form.trustedProxies"
                class="mono"
                :placeholder="t('settingsExtra.trustedProxiesPlaceholder')"
                clearable
              />
            </div>
            <!-- F10.20：WAF 豁免 IP（管理员保护第二来源），保存同区生效 -->
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.wafTrustedIps') }}</div>
                <div class="row-hint">{{ t('settingsExtra.wafTrustedIpsHint') }}</div>
              </div>
              <NInput
                v-model:value="form.wafTrustedIps"
                class="mono"
                :placeholder="t('settingsExtra.wafTrustedIpsPlaceholder')"
                clearable
              />
            </div>
          </div>
          <p class="foot-hint">{{ t('settingsExtra.securityHotHint') }}</p>
          <div class="pane-actions">
            <button class="btn btn--primary" @click="saveSecurity">{{ t('common.save') }}</button>
          </div>

          <!-- WAF 预设：一键把常见攻击特征落成 block 规则 -->
          <div class="group waf-group">
            <div class="waf-head">
              <div class="row-label">{{ t('waf.title') }}</div>
              <div class="row-hint">{{ t('waf.hint') }}</div>
            </div>
            <div v-for="preset in wafPresets" :key="preset.key" class="row-item">
              <div class="row-main">
                <div class="row-label">{{ wafLabel(preset.key, preset.name) }}</div>
                <div class="row-hint">{{ wafDesc(preset.key, preset.description) }}</div>
              </div>
              <div class="waf-side">
                <span class="mono muted">{{ t('waf.rules', { n: preset.ruleCount }) }}</span>
                <NSwitch
                  :value="preset.enabled"
                  :loading="wafBusy === preset.key"
                  @update:value="(v: boolean) => toggleWaf(preset, v)"
                />
              </div>
            </div>
            <p v-if="wafLoading && wafPresets.length === 0" class="foot-hint">{{ t('common.loading') }}</p>
            <p v-else-if="!wafLoading && wafPresets.length === 0" class="foot-hint">{{ t('waf.loadFailed') }}</p>
          </div>
          <!-- IP 封禁的全局默认方式 / 作用域：属于安全策略，从「网络」归类移入 -->
          <div class="group">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.bannedDefaultMethod') }}</div>
                <div class="row-hint">{{ t('settingsExtra.bannedDefaultMethodHint') }}</div>
              </div>
              <div class="ctl ctl--sm">
                <NSelect v-model:value="form.bannedDefaultMethod" :options="bannedMethodOptions" @update:value="saveBannedMethod" />
              </div>
            </div>
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('settingsExtra.banScope') }}</div>
                <div class="row-hint">{{ t('settingsExtra.banScopeHint') }}</div>
              </div>
              <div class="ctl ctl--sm">
                <NSelect v-model:value="form.banScope" :options="banScopeOptions" @update:value="saveBanScope" />
              </div>
            </div>
          </div>
        </section>

        <!-- ============ API 密钥（v0.11.3 独立入口） ============ -->
        <section v-show="cat === 'apikey'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catApiKey') }}</h2>
          <p class="foot-hint mt0">{{ t('settingsExtra.apiKeyDesc') }}</p>

          <div class="group api-key-group">
            <div class="waf-head">
              <div class="row-label">{{ t('settingsExtra.apiKeyTitle') }}</div>
              <div class="row-hint">{{ t('settingsExtra.apiKeyHint') }}</div>
              <button class="btn btn--primary" @click="openKeyDialog">{{ t('settingsExtra.apiKeyCreate') }}</button>
            </div>

            <p v-if="apiKeyLoading" class="foot-hint">{{ t('common.loading') }}</p>
            <p v-else-if="apiKeys.length === 0" class="foot-hint" v-html="t('settingsExtra.apiKeyEmpty')"></p>
            <div v-for="k in apiKeys" :key="k.id" class="row-item">
              <div class="row-main">
                <div class="row-label">
                  {{ k.name }}
                  <span class="pill" :class="k.enabled && !k.expired ? 'pill--ok' : 'pill--muted'">
                    {{ k.expired ? t('settingsExtra.apiKeyExpired') : k.enabled ? t('settingsExtra.apiKeyEnabled') : t('settingsExtra.apiKeyDisabled') }}
                  </span>
                </div>
                <div class="row-hint mono">
                  {{ k.prefix }}…
                  <template v-if="k.scopes.length"> · {{ scopeSummary(k.scopes) }}</template>
                  <template v-if="k.lastUsedAt"> · {{ t('settingsExtra.apiKeyLastUsed') }} {{ formatTime(k.lastUsedAt) }}</template>
                  <template v-if="k.expiresAt"> · {{ t('settingsExtra.apiKeyExpires') }} {{ formatTime(k.expiresAt) }}</template>
                </div>
              </div>
              <div class="api-key-actions">
                <NSwitch :value="k.enabled" @update:value="(v: boolean) => toggleKey(k, v)" />
                <button class="btn btn--sm" @click="openScopesDialog(k)">{{ t('settingsExtra.apiKeyEditScopes') }}</button>
                <button class="btn btn--sm btn--danger" @click="revokeKey(k)">{{ t('common.delete') }}</button>
              </div>
            </div>
          </div>

          <p class="foot-hint">{{ t('settingsExtra.apiKeySecurityHint') }}</p>

          <!-- v2.0.0-a14：交互式 API 文档（拿到密钥后可在本页直接试调 /api/v1） -->
          <details class="api-docs-fold">
            <summary>{{ t('apiDocs.foldTitle') }}</summary>
            <ApiDocsPanel />
          </details>
        </section>

        <!-- ============ IP 封禁（v0.11.4 独立入口） ============ -->
        <section v-show="cat === 'ipban'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catIpBan') }}</h2>
          <p class="foot-hint mt0">{{ t('ipBan.desc') }}</p>
          <IpBanPanel />
          <p class="foot-hint">{{ t('ipBan.antibotLinkHint') }}</p>
        </section>

        <!-- ============ 智能反爬（v0.11.6 独立入口） ============ -->
        <section v-show="cat === 'antibot'" class="pane">
          <h2 class="pane-title">{{ t('antibot.sectionTitle') }}</h2>
          <p class="foot-hint mt0">{{ t('antibot.sectionHint') }}</p>
          <CrawlerSettingsPanel />
        </section>

        <!-- ============ 集群 master/slave（v2.0.0-a14，一期） ============ -->
        <section v-show="cat === 'cluster'" class="pane">
          <h2 class="pane-title">{{ t('cluster.title') }}</h2>
          <p class="foot-hint mt0">{{ t('cluster.experimentalHint') }}</p>
          <ClusterPanel ref="clusterPanel" />
        </section>

        <!-- ============ CDN 缓存（v2.0.0-a14，一期） ============ -->
        <section v-show="cat === 'cdn'" class="pane">
          <h2 class="pane-title">{{ t('cdn.title') }}</h2>
          <p class="foot-hint mt0">{{ t('cdn.experimentalHint') }}</p>
          <CdnPanel ref="cdnPanel" />
        </section>

        <!-- ============ 使用文档（v0.11.4） ============ -->
        <section v-show="cat === 'docs'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catDocs') }}</h2>
          <DocsView />
        </section>

        <!-- ============ 配置加密导出 / 恢复 ============ -->
        <section v-show="cat === 'config'" class="pane">
          <h2 class="pane-title">{{ t('config.title') }}</h2>
          <p class="foot-hint mt0">{{ t('config.desc') }}</p>

          <div class="group">
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('config.exportSection') }}</div>
                <div class="row-hint">{{ t('config.exportDesc') }}</div>
              </div>
              <NInput
                v-model:value="exportPassphrase"
                type="password"
                show-password-on="click"
                autocomplete="off"
                :placeholder="t('config.passphrase')"
              />
              <div class="row-hint">{{ t('config.passphraseHint') }}</div>
              <div class="pane-actions">
                <button class="btn btn--primary" :disabled="exporting" @click="doExportConfig">
                  {{ exporting ? t('common.loading') : t('config.exportBtn') }}
                </button>
              </div>
            </div>

            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('config.importSection') }}</div>
                <div class="row-hint">{{ t('config.importDesc') }}</div>
              </div>
              <div class="pane-actions">
                <button class="btn" @click="importOpen = true">{{ t('config.importBtn') }}</button>
              </div>
            </div>
          </div>

          <!-- v0.10.3：完整备份（含规则/规则组/会话/封禁/证书） -->
          <h2 class="pane-title mt">{{ t('config.backupTitle') }}</h2>
          <p class="foot-hint mt0">{{ t('config.backupDesc') }}</p>
          <div class="group">
            <div class="row-item row-item--stack">
              <div class="row-main">
                <div class="row-label">{{ t('config.backupExportSection') }}</div>
                <div class="row-hint">{{ t('config.backupExportDesc') }}</div>
              </div>
              <NInput
                v-model:value="backupPassphrase"
                type="password"
                show-password-on="click"
                autocomplete="off"
                :placeholder="t('config.passphrase')"
              />
              <div class="pane-actions">
                <button class="btn btn--primary" :disabled="backingUp" @click="doExportBackup">
                  {{ backingUp ? t('common.loading') : t('config.backupExportBtn') }}
                </button>
                <button class="btn" @click="pickRestoreFile">{{ t('config.backupRestoreBtn') }}</button>
              </div>
            </div>
          </div>

          <NModal
            :show="restoreOpen"
            preset="card"
            :title="t('config.backupRestoreTitle')"
            :style="{ width: '520px' }"
            :bordered="false"
            :segmented="{ content: 'soft', footer: 'soft' }"
            @update:show="restoreOpen = $event"
          >
            <p class="foot-hint mt0">{{ t('config.backupRestoreWarn') }}</p>
            <div class="pane-actions mb">
              <button class="btn" @click="doPreviewRestore">{{ t('config.backupPreviewBtn') }}</button>
            </div>
            <div v-if="restorePreview.length > 0" class="restore-list">
              <div v-for="row in restorePreview" :key="row.table" class="restore-row mono">
                <span>{{ row.table }}</span>
                <span>{{ t('config.backupRows', { n: row.rows }) }}</span>
              </div>
            </div>
            <template #footer>
              <button class="btn" @click="restoreOpen = false">{{ t('common.cancel') }}</button>
              <button class="btn btn--danger" :disabled="restoring" @click="doRestore">
                {{ restoring ? t('common.loading') : t('config.backupRestoreConfirm') }}
              </button>
            </template>
          </NModal>
        </section>

        <!-- ============ 审计日志 ============ -->
        <section v-show="cat === 'audit'" class="pane">
          <h2 class="pane-title">{{ t('settingsExtra.catAudit') }}</h2>
          <div class="card table-card">
            <NDataTable
              :columns="auditColumns"
              :data="auditLogs"
              :row-key="(row: AuditLog) => row.id"
              :bordered="false"
              size="small"
              :scroll-x="1050"
            />
            <div class="hint">{{ t('audit.total', { n: auditTotal }) }}</div>
          </div>
        </section>

        <!-- ============ 统计（原 /stats 独立页下沉，F10.11） ============ -->
        <section v-if="cat === 'stats'" class="pane">
          <StatsManageView :embedded="true" />
        </section>

        <!-- ============ 插件（原 /plugins 独立页下沉） ============ -->
        <section v-if="cat === 'plugins'" class="pane">
          <PluginsView :embedded="true" />
        </section>

        <!-- ============ 日志（原 /settings/logs、/logs 独立页下沉） ============ -->
        <section v-if="cat === 'logs'" class="pane">
          <LogsView :embedded="true" />
        </section>

        <!-- ============ 关于（原 /about 独立页下沉） ============ -->
        <section v-if="cat === 'about'" class="pane">
          <AboutView :embedded="true" />
          <div class="group onboarding-replay">
            <div class="row-item">
              <div class="row-main">
                <div class="row-label">{{ t('onboarding.replayTitle') }}</div>
                <div class="row-hint">{{ t('onboarding.replayHint') }}</div>
              </div>
              <button class="btn btn--sm" type="button" @click="replayOnboarding">
                {{ t('onboarding.replay') }}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>

    <ConfigImportDialog v-model="importOpen" @imported="onConfigImported" />
  </div>
  <!-- v0.11.1：新建 API 密钥（明文只显示一次）；v0.11.6：同一弹窗兼作改权限 -->
  <NModal
    :show="keyDialog"
    preset="card"
    :title="editingKeyId ? t('settingsExtra.apiKeyScopesTitle') : t('settingsExtra.apiKeyCreate')"
    :style="{ width: 'min(640px, 94vw)' }"
    :bordered="false"
    :segmented="{ content: 'soft', footer: 'soft' }"
    class="key-dialog"
    @update:show="keyDialog = $event"
  >
    <div v-if="!createdKey">
      <div class="key-form">
        <div v-if="!editingKeyId" class="field">
          <div class="label">{{ t('settingsExtra.apiKeyName') }}</div>
          <NInput v-model:value="newKey.name" placeholder="如 ygk-query / 运维脚本" />
        </div>
        <div class="field">
          <div class="label">{{ t('settingsExtra.apiKeyScopes') }}</div>
          <div class="scope-matrix">
            <div v-for="g in scopeGroups" :key="g.group" class="scope-group">
              <label class="scope-group-head">
                <NCheckbox
                  :checked="groupChecked(g.ids)"
                  :indeterminate="groupIndeterminate(g.ids)"
                  @update:checked="(v: boolean) => toggleGroup(g.ids, v)"
                />
                <span class="scope-group-name">{{ g.label }}</span>
                <span class="scope-group-count mono">{{ g.ids.filter((id) => newKey.scopes.includes(id)).length }}/{{ g.ids.length }}</span>
              </label>
              <div class="scope-items">
                <NCheckbox
                  v-for="sc in g.items"
                  :key="sc.id"
                  :checked="newKey.scopes.includes(sc.id)"
                  @update:checked="(v: boolean) => toggleScope(sc.id, v)"
                >
                  <span class="scope-label">{{ sc.label }}</span>
                  <span class="scope-id mono">{{ sc.id }}</span>
                  <span class="scope-hint">{{ sc.hint }}</span>
                </NCheckbox>
              </div>
            </div>
          </div>
          <div class="scope-custom">
            <NInput
              v-model:value="customScope"
              size="small"
              placeholder="traffic:*  或  *"
              @keyup.enter="addCustomScope"
            />
            <button class="btn btn--sm" type="button" @click="addCustomScope">{{ t('common.add') }}</button>
          </div>
          <div v-if="wildcardScopes.length" class="scope-wildcards">
            <span v-for="w in wildcardScopes" :key="w" class="pill pill--muted mono">
              {{ w }}
              <button type="button" class="pill-x" @click="removeCustomScope(w)">×</button>
            </span>
          </div>
          <p class="foot-hint">{{ t('settingsExtra.apiKeyWildcardHint') }}</p>
        </div>
        <div v-if="!editingKeyId" class="field">
          <div class="label">{{ t('settingsExtra.apiKeyDays') }}</div>
          <NInputNumber v-model:value="newKey.days" :min="0" :max="3650" />
        </div>
      </div>
    </div>
    <div v-else class="created-key">
      <p>请立即复制保存，关闭后无法再次查看完整密钥：</p>
      <code>{{ createdKey }}</code>
      <button class="btn" @click="copyCreatedKey">复制</button>
    </div>
    <template #footer>
      <button class="btn" @click="keyDialog = false">{{ createdKey ? '关闭' : t('common.cancel') }}</button>
      <button
        v-if="!createdKey"
        class="btn btn--primary"
        :disabled="keyBusy"
        @click="editingKeyId ? saveScopes() : createKey()"
      >
        {{ keyBusy ? t('common.loading') : editingKeyId ? t('common.save') : t('common.create') }}
      </button>
    </template>
  </NModal>

</template>

<style scoped>
.layout {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: var(--sp-7);
  align-items: start;
}
.cats {
  display: flex;
  flex-direction: column;
  gap: 2px;
  position: sticky;
  top: 20px;
  /* 吸顶分类导航必须是实心底色：否则滚动时右侧面板文字会从导航缝隙里透出来，糊在一起 */
  background: var(--bg);
  border-radius: var(--radius-panel);
  padding: var(--sp-2);
}
.cat {
  appearance: none;
  border: 0;
  background: transparent;
  text-align: left;
  font-family: inherit;
  font-size: var(--text-md);
  font-weight: 500;
  color: var(--ink-2);
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--ctl-radius-sm);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.cat:hover {
  background: var(--field);
}
.cat.on {
  background: var(--accent-8);
  color: var(--accent);
  font-weight: 650;
}
.panes {
  min-width: 0;
}
/* v2.0.0-a14：统一设置页容器间距。
   历史问题：只有 ".group + .group" 才有 margin-top，一旦 group 之间夹了 .subhead /
   卡片 / 面板，间距就丢失，出现"个别容器贴在一起没间距"。
   改为 lobotomized-owl：.pane 内所有相邻块级子元素统一加纵向间距，
   .pane-title / .subhead 自带 margin，用 :where 排除避免叠加。 */
.pane {
  animation: fade 0.18s ease;
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.pane > :where(.pane-title, .subhead) {
  margin-bottom: calc(var(--sp-4) * -1 + var(--sp-2));
}
/* 间距改由 .pane 的 gap 统一提供，抵消 .group 全局的相邻 margin，避免叠加 */
.pane .group + .group {
  margin-top: 0;
}
@keyframes fade {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.pane-title {
  margin: 0 0 14px;
  font-size: var(--text-xl);
  font-weight: 700;
  letter-spacing: -0.01em;
}
.ota-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  min-width: 0;
}
.ota-row :deep(.n-input),
.ota-row :deep(.n-base-selection) {
  flex: 1;
  min-width: 0;
}
/* v2.0.0-a5：OTA 权威源卡片 */
.ota-source-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--sp-2);
  width: 100%;
}
.ota-source-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
  color: var(--ink);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background 0.15s;
}
.ota-source-card:hover:not(:disabled) {
  border-color: var(--accent, #5b8def);
}
.ota-source-card.is-active {
  border-color: var(--accent, #5b8def);
  box-shadow: inset 0 0 0 1px var(--accent, #5b8def);
}
.ota-source-card:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
.ota-source-card.is-down {
  opacity: 0.5;
}
.os-name {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  min-width: 0;
  font-size: var(--text-md);
}
.os-latency {
  font-family: var(--font-mono, monospace);
  font-size: var(--text-sm);
  color: var(--ok, #2e9e5b);
  flex: none;
}
.os-latency--bad {
  color: var(--bad, #d64545);
}
.ota-locked-hint {
  margin-top: 12px;
}
.pill--sm {
  padding: 1px var(--sp-2);
  font-size: var(--text-2xs);
}
.security-group {
  margin-top: 16px;
}

/* Under Attack 应急模式卡片：开启时用警示色描边提醒当前处于限速状态 */
.under-attack-group {
  margin-top: var(--sp-1);
  border-left: 3px solid var(--warn);
  padding-left: var(--sp-3);
}
.under-attack-group--on {
  background: rgba(180, 83, 9, 0.08);
}
.under-attack-stat {
  color: var(--warn);
  font-weight: 600;
}
.under-attack-foot {
  margin: var(--sp-2) 0 0;
}

/* v0.10.4 长按门限滑杆：滑轨 + 实时数值 */
.slider-row {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  width: 100%;
  min-width: 0;
  padding: 0 var(--sp-1);
}
.slider-row__bar {
  flex: 1;
  min-width: 0;
}
.slider-row__val {
  flex: none;
  min-width: 62px;
  text-align: right;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

/* v1.0.1 控件尺寸档位：三张卡片各自画出「输入框 + 按钮」的真实比例 */
.density-picker {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--sp-3);
  width: 100%;
}
.density-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-2);
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
}
.density-card:hover {
  border-color: var(--hover-line-strong);
  background: var(--hover-bg);
}
.density-card.on {
  border-color: var(--accent);
  background: var(--accent-8);
  box-shadow: 0 0 0 3px var(--accent-16);
}
.density-preview {
  display: flex;
  align-items: flex-end;
  gap: var(--sp-2);
  width: 100%;
  height: 30px;
}
.dp-input,
.dp-btn {
  display: block;
  border-radius: 5px;
  background: var(--line);
}
.dp-input {
  flex: 1;
  border: 1px solid var(--line);
  background: var(--field);
}
.dp-btn {
  flex: 0 0 26px;
  background: var(--accent-40);
}
/* 三档用固定像素画出真实差异，避免「三张卡片看起来一样」 */
.density-preview--compact .dp-input,
.density-preview--compact .dp-btn {
  height: 14px;
}
.density-preview--cozy .dp-input,
.density-preview--cozy .dp-btn {
  height: 18px;
}
.density-preview--large .dp-input,
.density-preview--large .dp-btn {
  height: 24px;
}
.density-name {
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--ink);
}
.density-card.on .density-name {
  color: var(--accent);
}
.density-hint {
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--muted);
}

@media (max-width: 560px) {
  .density-picker {
    grid-template-columns: 1fr;
  }
}

.waf-group {
  margin-top: 16px;
  padding-top: var(--sp-1);
}
.swatches {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.swatch {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  border: 2px solid transparent;
  box-shadow: 0 0 0 1px var(--line) inset;
  cursor: pointer;
  padding: 0;
  position: relative;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}
.swatch:hover {
  transform: scale(1.06);
}
.swatch.on {
  border-color: var(--surface);
  box-shadow: 0 0 0 2px var(--ink);
}
.swatch--custom {
  display: grid;
  place-items: center;
  background: var(--field);
  color: var(--muted);
  font-size: var(--text-lg);
  font-weight: 600;
  overflow: hidden;
}
.swatch--custom input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}
.swatch--reset {
  width: auto;
  height: 28px;
  border-radius: 999px;
  padding: 0 var(--sp-3);
  background: transparent;
  border: 1px solid var(--line);
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-xs);
  font-weight: 600;
  box-shadow: none;
}
.swatch--reset:hover {
  color: var(--ink);
  border-color: var(--muted);
}

@media (max-width: 899px) {
  .layout {
    grid-template-columns: 1fr;
    gap: var(--sp-4);
  }
  .cats {
    position: static;
    flex-direction: row;
    gap: var(--sp-2);
    overflow-x: auto;
    padding-bottom: 2px;
    scrollbar-width: none;
  }
  .cats::-webkit-scrollbar {
    display: none;
  }
  .cat {
    flex: 0 0 auto;
    padding: var(--sp-2) var(--sp-3);
    border-radius: 999px;
    border: 1px solid var(--line);
    font-size: var(--text-sm);
  }
  .cat.on {
    border-color: transparent;
  }
  .group {
    padding: 0 var(--sp-4);
  }
  .row-item {
    flex-wrap: wrap;
    gap: var(--sp-3);
  }
  .ctl--md,
  .ctl--sm {
    width: 100%;
  }
  .ota-row {
    flex-direction: column;
    align-items: stretch;
  }
  .val {
    text-align: left;
  }
}

/* v0.11.1：API 密钥 */
.api-key-group .waf-head {
  align-items: center;
}
.api-key-group .waf-head .btn {
  margin-left: auto;
}
.api-key-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex: none;
}
.api-key-group .row-label .pill {
  margin-left: 8px;
  font-weight: 500;
}
.pill--muted {
  opacity: 0.6;
}
/* v0.11.6：权限分组矩阵 */
.scope-matrix {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: var(--sp-3);
  width: 100%;
}
.scope-group {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3) var(--sp-3);
  background: var(--surface);
}
.scope-group-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding-bottom: var(--sp-2);
  margin-bottom: 4px;
  border-bottom: 1px solid var(--line-soft);
  cursor: pointer;
}
.scope-group-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.scope-group-count {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--muted);
}
.scope-items {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.scope-items :deep(.n-checkbox) {
  height: auto;
  margin-right: 0;
  padding: 3px 0;
  align-items: flex-start;
}
.scope-items :deep(.n-checkbox__label) {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--sp-2);
  line-height: 1.5;
  white-space: normal;
}
.key-form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-4);
}
.key-form .label {
  font-size: var(--text-sm);
  color: var(--ink-2);
  margin-bottom: 6px;
}
.scope-custom {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-top: 10px;
  width: 100%;
  max-width: 320px;
}
.scope-wildcards {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-top: 8px;
}
.pill-x {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 0 0 var(--sp-1);
  font-size: var(--text-sm);
  line-height: 1;
}
.scope-label {
  font-weight: 500;
}
.scope-id {
  font-size: var(--text-2xs);
  color: var(--muted);
}
.scope-hint {
  margin-left: 8px;
  font-size: var(--text-xs);
  opacity: 0.6;
}
.created-key code {
  display: block;
  margin: 8px 0;
  padding: var(--sp-3) var(--sp-3);
  border-radius: var(--ctl-radius-sm);
  background: rgba(127, 127, 127, 0.12);
  font-family: var(--mono, monospace);
  font-size: var(--text-sm);
  word-break: break-all;
}
.created-key p {
  margin: 0;
  font-size: var(--text-sm);
  opacity: 0.75;
}

/* v2.0.0 预览版引擎 */
.engine-group {
  margin-bottom: 16px;
}
.engine-detail {
  margin-top: 12px;
  padding: var(--sp-3) var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
}
.engine-detail__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  margin-bottom: 10px;
}
.engine-detail__actions {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.engine-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: var(--sp-3) var(--sp-4);
}
.engine-cell {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  min-width: 0;
}
.engine-cell__k {
  font-size: var(--text-xs);
  color: var(--muted);
}
.engine-cell__v {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  font-size: var(--text-sm);
  color: var(--ink);
  min-width: 0;
}
.engine-cell__v.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: block;
}
/* 引擎档位能力对照（折叠） */
.engine-caps {
  margin-top: 12px;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  padding: var(--sp-3) var(--sp-4);
}
.engine-caps > summary {
  cursor: pointer;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
  list-style: none;
}
.engine-caps > summary::-webkit-details-marker { display: none; }
.engine-caps > summary::before {
  content: '▸';
  display: inline-block;
  margin-right: 6px;
  color: var(--muted);
  transition: transform 0.18s ease;
}
.engine-caps[open] > summary::before { transform: rotate(90deg); }
.engine-caps__hint {
  margin: 8px 0;
  font-size: var(--text-xs);
  color: var(--muted);
  line-height: 1.5;
}
.engine-caps__scroll {
  overflow-x: auto;
  overscroll-behavior: contain;
}
.engine-caps__table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-xs);
}
.engine-caps__table th,
.engine-caps__table td {
  padding: var(--sp-2) var(--sp-2);
  text-align: left;
  border-bottom: 1px solid var(--line-soft);
  white-space: nowrap;
}
.engine-caps__table th {
  color: var(--muted);
  font-weight: 600;
}
.engine-caps__table td:first-child {
  white-space: normal;
  min-width: 220px;
}
.engine-caps__table .cap-yes { color: var(--ok, #16a34a); font-weight: 600; }
.engine-caps__table .cap-fallback { color: var(--warn, #d97706); }
.engine-caps__legend {
  display: flex;
  gap: var(--sp-4);
  margin-top: 8px;
  font-size: var(--text-xs);
}
/* 分类内子分组标题：让「网络」这类内容较多的分类层次清晰 */
.subhead {
  margin: 18px 0 8px;
  padding-left: var(--sp-2);
  border-left: 3px solid var(--accent, var(--ink-2));
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--ink);
}
.subhead:first-of-type {
  margin-top: 4px;
}
/* v2.0.0-a14：交互式 API 文档折叠区 */
.api-docs-fold {
  margin-top: 8px;
  padding: var(--sp-3) var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  background: var(--surface);
}
.api-docs-fold > summary {
  cursor: pointer;
  font-weight: 700;
  font-size: var(--text-md);
  color: var(--ink);
}
.api-docs-fold[open] > summary {
  margin-bottom: 16px;
}
</style>
