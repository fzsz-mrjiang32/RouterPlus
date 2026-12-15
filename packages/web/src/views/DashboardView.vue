<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import SectionTabs from '../components/SectionTabs.vue';
import LineChart from '../components/LineChart.vue';
import { gql } from '../api';
import { withBase } from '../base';
import { t } from '../i18n';
import { readSilentRefresh } from '../utils/prefs';
import { useQueryTab } from '../composables/useQueryTab';
import { useVisibilityPoll } from '../composables/useVisibilityPoll';
import type { Stats, StatusBuckets } from '../types';

/** GraphQL 字段清单：SSE 推送的数据结构与之一致（同一个 trafficService.stats） */
const STATS_FIELDS = `
  total matched avgDurationMs errorRate errorRateReady rangeHours
  p50 p95 p99 reqPerSec bytesIn bytesOut bytesTotal
  statusBuckets { s2xx s3xx s4xx s5xx sBlocked }
  series { hour total matched }
  hourly { hour total matched p95 bytesIn bytesOut }
  topPaths { path route count }
  byMethod { method count }
  byStatus { status count }
  topRules { ruleId name count }
`;

/**
 * v0.10.1 概览拆两页：概览（趋势 + 状态码 + 小时明细 + Top 路径）/ 统计（分布与排行）。
 * 状态走 ?tab=，与规则页同一套 useQueryTab，刷新/分享/前进后退都保持位置。
 */
const pageTab = useQueryTab('tab', ['overview', 'stats'], 'overview');
/**
 * 页签必须指向**已注册**的路由。v0.11.8 起 `/` 是欢迎主页，概览下沉到 `/overview`，
 * 页签走规范路径 `/overview?tab=`（`/dashboard` 仅作兼容重定向），刷新/分享均保持位置。
 */
const DASH_TABS = [
  { to: '/overview?tab=overview', key: 'dashboard.tabOverview' },
  { to: '/overview?tab=stats', key: 'dashboard.tabStats' },
];

/** 关闭 SSE 时的兜底轮询间隔 */
const POLL_INTERVAL_MS = 30_000;

const stats = ref<Stats | null>(null);
/** 只在「手动/首次加载」时置 true；SSE 静默刷新绝不触发骨架 */
const loading = ref(false);
const errorMsg = ref('');
/** 是否启用 SSE 静默刷新（设置页可关，关闭后退回轮询） */
const silent = ref(readSilentRefresh());
/** SSE 当前是否处于连接态（仅用于页头展示「实时」标记） */
const sseLive = ref(false);

let es: EventSource | null = null;
let sseWarned = false;

/* 轮询兜底统一走可见性感知 composable：后台停发、回前台补一次、慢请求去重 */
const dashboardPoll = useVisibilityPoll(() => load(false), POLL_INTERVAL_MS);

const hitRate = computed(() => {
  if (!stats.value || stats.value.total === 0) return 0;
  return Math.round((stats.value.matched / stats.value.total) * 1000) / 10;
});

const errorRatePct = computed(() => (stats.value ? Math.round(stats.value.errorRate * 1000) / 10 : 0));

/**
 * v0.11.4 流量消耗：单位可调，默认 MB。
 * 字节基数用 1024（与系统其它体积口径一致），保留两位小数。
 */
type ByteUnit = 'B' | 'KB' | 'MB' | 'GB';
const BYTE_UNITS: Array<{ id: ByteUnit; label: string }> = [
  { id: 'B', label: 'B' },
  { id: 'KB', label: 'KB' },
  { id: 'MB', label: 'MB' },
  { id: 'GB', label: 'GB' },
];
const BYTE_PREF_KEY = 'cc-traffic-unit';
const byteUnit = ref<ByteUnit>(readByteUnit());

function readByteUnit(): ByteUnit {
  try {
    const saved = localStorage.getItem(BYTE_PREF_KEY) as ByteUnit | null;
    if (saved && BYTE_UNITS.some((u) => u.id === saved)) return saved;
  } catch {
    /* 忽略 */
  }
  return 'MB';
}

function setByteUnit(unit: ByteUnit): void {
  byteUnit.value = unit;
  try {
    localStorage.setItem(BYTE_PREF_KEY, unit);
  } catch {
    /* 忽略 */
  }
}

const BYTE_DIVISOR: Record<ByteUnit, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

function formatBytes(bytes: number | undefined, unit: ByteUnit): string {
  const value = Number(bytes ?? 0) / BYTE_DIVISOR[unit];
  if (unit === 'B') return String(Math.round(value));
  return value >= 100 ? value.toFixed(1) : value.toFixed(2);
}

const trafficTotal = computed(() => formatBytes(stats.value?.bytesTotal, byteUnit.value));
const trafficIn = computed(() => formatBytes(stats.value?.bytesIn, byteUnit.value));
const trafficOut = computed(() => formatBytes(stats.value?.bytesOut, byteUnit.value));

/**
 * v0.11.6 概览流量条形图：按小时堆叠（下行=响应体 / 上行=请求体）。
 * 高度按窗口内「单小时最大字节数」归一化，空小时留 0 高度占位，
 * 这样 24 根柱子等宽排列，时间轴不会因为空桶而错位。
 */
interface TrafficBar {
  hour: string;
  label: string;
  bytesIn: number;
  bytesOut: number;
  /** 堆叠总高度百分比（0~100） */
  height: number;
  /** 段高百分比：in / out 各占总量多少 */
  inPct: number;
  outPct: number;
  title: string;
}

const trafficBars = computed<TrafficBar[]>(() => {
  const rows = stats.value?.hourly ?? [];
  if (rows.length === 0) return [];
  const peak = Math.max(1, ...rows.map((r) => (r.bytesIn ?? 0) + (r.bytesOut ?? 0)));
  return rows.map((r) => {
    const bytesIn = r.bytesIn ?? 0;
    const bytesOut = r.bytesOut ?? 0;
    const total = bytesIn + bytesOut;
    const d = new Date(r.hour);
    const label = `${String(d.getHours()).padStart(2, '0')}:00`;
    return {
      hour: r.hour,
      label,
      bytesIn,
      bytesOut,
      height: total > 0 ? Math.max(3, (total / peak) * 100) : 0,
      inPct: total > 0 ? (bytesIn / total) * 100 : 0,
      outPct: total > 0 ? (bytesOut / total) * 100 : 0,
      title: `${label} · ${t('dashboard.trafficIn')} ${formatBytes(bytesIn, byteUnit.value)}${byteUnit.value} · ${t('dashboard.trafficOut')} ${formatBytes(bytesOut, byteUnit.value)}${byteUnit.value}`,
    };
  });
});

/** 横轴每 4 小时标一次，避免 24 个标签挤在一起 */
const trafficBarLabels = computed(() =>
  trafficBars.value.map((b, i) => ({ ...b, showLabel: i % 4 === 0 })),
);

const avgLatency = computed(() => (stats.value ? Math.round(stats.value.avgDurationMs) : 0));

const p95 = computed(() => (stats.value ? Math.round(stats.value.p95) : 0));
const p50 = computed(() => (stats.value ? Math.round(stats.value.p50) : 0));
const p99 = computed(() => (stats.value ? Math.round(stats.value.p99) : 0));

/** 吞吐：服务端给的是「窗口内平均 req/s」，小于 1 时保留两位，便于观察低流量 */
const throughput = computed(() => {
  const v = stats.value?.reqPerSec ?? 0;
  // 低流量站点（几十条/天）的 req/s 只有千分之几，四舍五入会变成 0，
  // 看起来像"没有吞吐"，所以小数位随量级自适应，极小值显式标成 <0.01。
  if (v >= 10) return String(Math.round(v));
  if (v >= 1) return v.toFixed(1);
  if (v >= 0.01) return v.toFixed(2);
  if (v > 0) return '<0.01';
  return '0';
});

const topPaths = computed(() => stats.value?.topPaths ?? []);

/** 点击 Top 路径 → 跳流量页按路径过滤看历史请求 */
const router = useRouter();
function openPathHistory(path: string): void {
  if (!path) return;
  void router.push({ path: '/traffic', query: { path } });
}

const topMax = computed(() => Math.max(1, ...topPaths.value.map((p) => p.count)));

/* ---------------- 统计子页：分布与排行 ---------------- */
const byMethod = computed(() => stats.value?.byMethod ?? []);
const byStatus = computed(() => stats.value?.byStatus ?? []);
const topRules = computed(() => stats.value?.topRules ?? []);

const methodMax = computed(() => Math.max(1, ...byMethod.value.map((r) => r.count)));
const statusMax = computed(() => Math.max(1, ...byStatus.value.map((r) => r.count)));
const ruleMax = computed(() => Math.max(1, ...topRules.value.map((r) => r.count)));

/** 状态码语义着色：2xx 正常 / 3xx 跳转 / 4xx 客户端 / 5xx 服务端 / 999 拦截 */
function statusCls(status: number): string {
  if (status === 999) return 'seg--blocked';
  if (status >= 500) return 'seg--5xx';
  if (status >= 400) return 'seg--4xx';
  if (status >= 300) return 'seg--3xx';
  if (status >= 200) return 'seg--2xx';
  return '';
}

/**
 * v0.11.7：统计/概览页点击 → 流量页并带上筛选条件。
 * 状态段（2xx/3xx/…）与精确状态码走 status；按小时明细/条形图走 from+to 时间段；
 * 方法分布走 method。流量页 onMounted 会把这些 query 落成筛选胶囊。
 */
function openTraffic(query: Record<string, string>): void {
  void router.push({ path: '/traffic', query });
}

/** 状态段 → 流量页（2xx/3xx/4xx/5xx 走范围语法；拦截走精确 999） */
function openStatusSegment(key: keyof StatusBuckets): void {
  const map: Record<keyof StatusBuckets, string> = {
    s2xx: '2xx',
    s3xx: '3xx',
    s4xx: '4xx',
    s5xx: '5xx',
    sBlocked: '999',
  };
  openTraffic({ status: map[key] });
}

/** 精确状态码 → 流量页 */
function openStatus(status: number): void {
  openTraffic({ status: String(status) });
}

/** 请求方法 → 流量页 */
function openMethod(method: string): void {
  if (!method) return;
  openTraffic({ method });
}

/** 某一小时 → 流量页（该小时的起止时间） */
function openHour(hourIso: string): void {
  const start = new Date(hourIso);
  if (Number.isNaN(start.getTime())) return;
  const end = new Date(start.getTime() + 3600_000 - 1);
  openTraffic({ from: start.toISOString(), to: end.toISOString() });
}

/** 命中规则排行点击 → 规则页定位并高亮 */
function openRule(ruleId: string): void {
  if (!ruleId) return;
  void router.push({ path: '/rules', query: { focus: ruleId } });
}

const pctOf = (count: number, total: number): number => Math.round((count / Math.max(1, total)) * 1000) / 10;

/* ---------------- 状态码分布 ---------------- */
const emptyBuckets: StatusBuckets = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, sBlocked: 0 };

const statusTotal = computed(() => {
  const b = stats.value?.statusBuckets ?? emptyBuckets;
  return b.s2xx + b.s3xx + b.s4xx + b.s5xx + b.sBlocked;
});

interface StatusSegment {
  key: keyof StatusBuckets;
  label: string;
  cls: string;
  count: number;
  pct: number;
}

const statusSegments = computed<StatusSegment[]>(() => {
  const b = stats.value?.statusBuckets ?? emptyBuckets;
  const total = statusTotal.value;
  const rows: Array<{ key: keyof StatusBuckets; label: string; cls: string }> = [
    { key: 's2xx', label: '2xx', cls: 'seg--2xx' },
    { key: 's3xx', label: '3xx', cls: 'seg--3xx' },
    { key: 's4xx', label: '4xx', cls: 'seg--4xx' },
    { key: 's5xx', label: '5xx', cls: 'seg--5xx' },
    // 999 由后端从 s5xx 拆出单列；不计入错误率（F9.3）
    { key: 'sBlocked', label: t('dashboard.blocked'), cls: 'seg--blocked' },
  ];
  return rows.map((r) => {
    const count = b[r.key];
    return { ...r, count, pct: total > 0 ? Math.round((count / total) * 1000) / 10 : 0 };
  });
});

/* ---------------- 按小时明细 ---------------- */
interface HourlyRow {
  hour: string;
  label: string;
  total: number;
  matched: number;
  p95: number;
}

/** 只列出有流量的小时，最新小时排最前；全空时表格由空态占位 */
const hourlyRows = computed<HourlyRow[]>(() => {
  const rows = stats.value?.hourly ?? [];
  return rows
    .filter((r) => r.total > 0)
    .slice()
    .reverse()
    .map((r) => {
      const d = new Date(r.hour);
      const hh = String(d.getHours()).padStart(2, '0');
      return { hour: r.hour, label: `${hh}:00`, total: r.total, matched: r.matched, p95: Math.round(r.p95) };
    });
});

function applyStats(next: Stats): void {
  stats.value = next;
  errorMsg.value = '';
}

async function load(showSpinner = false): Promise<void> {
  if (showSpinner) loading.value = true;
  try {
    const data = await gql<{ stats: Stats }>(`query Dashboard { stats(range: 24) { ${STATS_FIELDS} } }`);
    applyStats(data.stats);
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e);
    if (showSpinner) ElMessage.error(errorMsg.value);
  } finally {
    loading.value = false;
  }
}

/* ---------------- SSE 静默刷新 ---------------- */
function stopSse(): void {
  sseLive.value = false;
  if (es) {
    es.close();
    es = null;
  }
}

function startSse(): void {
  stopSse();
  try {
    // EventSource 无法自定义请求头，凭证靠同源 HttpOnly cookie（服务端也接受 ?token=）
    es = new EventSource(withBase('/events'));
  } catch {
    startPolling();
    return;
  }
  sseLive.value = true;

  es.onmessage = (ev: MessageEvent<string>) => {
    try {
      const payload = JSON.parse(ev.data) as { type?: string; data?: Stats };
      if (payload.type === 'stats' && payload.data) applyStats(payload.data);
    } catch {
      /* 单帧损坏直接丢弃，等下一帧 */
    }
  };

  es.onerror = () => {
    if (!sseWarned) {
      sseWarned = true;
      console.warn('[dashboard] SSE 连接异常，交由 EventSource 原生重连');
    }
    sseLive.value = false;
    // CLOSED = 浏览器已放弃重连（如 401 / 服务端下线），退回轮询保证数据仍会更新
    if (es && es.readyState === EventSource.CLOSED) {
      stopSse();
      startPolling();
    }
  };
}

/* ---------------- 轮询兜底 ---------------- */
function stopPolling(): void {
  dashboardPoll.stop();
}

function startPolling(): void {
  dashboardPoll.start();
}

onMounted(async () => {
  await load(true);
  if (silent.value) startSse();
  else startPolling();
});

onUnmounted(() => {
  stopSse();
  stopPolling();
});
</script>

<template>
  <div class="dashboard">
    <SectionTabs :items="DASH_TABS" :active="`/overview?tab=${pageTab}`" />

    <PageHeader :title="t('dashboard.title')" :subtitle="pageTab === 'stats' ? t('dashboard.statsSubtitle') : t('dashboard.last24h')">
      <template #actions>
        <span v-if="sseLive" class="pill pill--ok live">{{ t('dashboard.live') }}</span>
        <span v-if="loading" class="mono muted">{{ t('common.loading') }}</span>
        <button class="btn" :disabled="loading" @click="load(true)">
          <LucideIcon name="refresh-cw" :size="14" />
          {{ t('common.refresh') }}
        </button>
      </template>
    </PageHeader>

    <div v-if="errorMsg" class="card card--tight err">{{ errorMsg }}</div>

    <!-- ============ Tab 1：概览 ============ -->
    <template v-if="pageTab === 'overview'">
    <!-- 顶部 4 指标：请求总量 / 吞吐 / P95 / 错误率 -->
    <div class="stat-grid">
      <div class="stat-card">
        <div class="label">{{ t('dashboard.totalRequests') }}</div>
        <div class="stat-value">{{ stats?.total ?? '—' }}</div>
        <div class="stat-foot mono">{{ t('dashboard.matched') }} {{ stats?.matched ?? 0 }}</div>
      </div>
      <div class="stat-card">
        <div class="label">{{ t('dashboard.throughput') }}</div>
        <div class="stat-value">{{ throughput }}<small>req/s</small></div>
        <div class="stat-foot mono">{{ t('dashboard.avgLatency') }} {{ avgLatency }}ms</div>
      </div>
      <div class="stat-card">
        <div class="label">{{ t('dashboard.p95') }}</div>
        <div class="stat-value">{{ p95 }}<small>ms</small></div>
        <div class="stat-foot mono">P50 {{ p50 }}ms · P99 {{ p99 }}ms</div>
      </div>
      <div class="stat-card">
        <div class="label">{{ t('dashboard.errors') }}</div>
        <div class="stat-value">
          <template v-if="stats && !stats.errorRateReady">{{ t('dashboard.insufficientSamples') }}</template>
          <template v-else>{{ errorRatePct }}<small>%</small></template>
        </div>
        <div class="stat-foot">
          <span v-if="stats && !stats.errorRateReady" class="pill">{{ t('dashboard.sampleHint') }}</span>
          <span v-else class="pill" :class="errorRatePct > 5 ? 'pill--bad' : 'pill--ok'">
            {{ errorRatePct > 5 ? '> 5%' : '≤ 5%' }}
          </span>
        </div>
      </div>
    </div>

    <!-- v0.11.4：流量消耗（单位可调，默认 MB）；v0.11.6：按小时条形图 -->
    <div class="card card--pad traffic-card">
      <div class="traffic-side">
        <!-- 标题与单位切换同一行；统计口径单独一行占满宽度。
             旧结构把副标题塞在标题的 flex 子项里，单位段一挤就折成「…最近 24 / 小时」。 -->
        <div class="traffic-head">
          <h2 class="card-title">{{ t('dashboard.trafficVolume') }}</h2>
          <div class="seg seg--unit">
            <button
              v-for="u in BYTE_UNITS"
              :key="u.id"
              type="button"
              :class="{ on: byteUnit === u.id }"
              @click="setByteUnit(u.id)"
            >
              {{ u.label }}
            </button>
          </div>
        </div>
        <div class="traffic-foot mono">{{ t('dashboard.trafficRange').replace('{h}', String(stats?.rangeHours ?? 24)) }}</div>
        <div class="traffic-value">
          {{ trafficTotal }}<small>{{ byteUnit }}</small>
        </div>
        <div class="traffic-legend">
          <span class="tlegend"><i class="tlegend-dot tlegend-dot--out"></i>{{ t('dashboard.trafficOut') }} <b class="mono">{{ trafficOut }}</b></span>
          <span class="tlegend"><i class="tlegend-dot tlegend-dot--in"></i>{{ t('dashboard.trafficIn') }} <b class="mono">{{ trafficIn }}</b></span>
        </div>
      </div>

      <div class="traffic-chart">
        <div v-if="trafficBars.length === 0 || !stats?.bytesTotal" class="empty traffic-empty">
          {{ t('dashboard.noData') }}
        </div>
        <div v-else class="tbars" role="img" :aria-label="t('dashboard.trafficVolume')">
          <button
            v-for="b in trafficBarLabels"
            :key="b.hour"
            class="tbar"
            type="button"
            :title="`${b.title} · ${t('dashboard.jumpTrafficHint')}`"
            @click="openHour(b.hour)"
          >
            <div class="tbar-track">
              <div class="tbar-stack" :style="{ height: `${b.height}%` }">
                <div class="tbar-seg tbar-seg--in" :style="{ height: `${b.inPct}%` }"></div>
                <div class="tbar-seg tbar-seg--out" :style="{ height: `${b.outPct}%` }"></div>
              </div>
            </div>
            <span class="tbar-x mono">{{ b.showLabel ? b.label : '' }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 中部：时序图 -->
    <div class="card card--pad chart-card">
      <div class="card-head">
        <div>
          <h2 class="card-title">{{ t('dashboard.volume') }}</h2>
          <div class="legend">
            <span class="legend-item"><i class="dot dot--accent"></i>{{ t('dashboard.requests') }}</span>
            <span class="legend-item"><i class="dot dot--ok"></i>{{ t('dashboard.matched') }}</span>
          </div>
        </div>
      </div>
      <LineChart v-if="stats" :series="stats.series" :height="250" />
    </div>

    <div class="grid-2">
      <!-- 状态码分布 -->
      <div class="card card--pad">
        <div class="card-head">
          <h2 class="card-title">{{ t('dashboard.statusCodes') }}</h2>
          <span class="mono muted">{{ statusTotal }} {{ t('dashboard.requestsUnit') }}</span>
        </div>

        <div v-if="statusTotal === 0" class="empty">{{ t('common.empty') }}</div>
        <template v-else>
          <div class="status-bar" role="img" :aria-label="t('dashboard.statusCodes')">
            <button
              v-for="s in statusSegments"
              :key="s.key"
              class="status-seg"
              :class="s.cls"
              :style="{ width: `${s.pct}%` }"
              :title="`${s.label}: ${s.count} · ${t('dashboard.jumpTrafficHint')}`"
              type="button"
              @click="openStatusSegment(s.key)"
            ></button>
          </div>
          <div class="status-legend">
            <button
              v-for="s in statusSegments"
              :key="s.key"
              class="status-item"
              type="button"
              :title="s.key === 'sBlocked' ? t('dashboard.blockedHint') : t('dashboard.jumpTrafficHint')"
              @click="openStatusSegment(s.key)"
            >
              <i class="dot" :class="s.cls"></i>
              <span class="mono">{{ s.label }}</span>
              <b class="mono">{{ s.count }}</b>
              <span class="muted mono">{{ s.pct }}%</span>
            </button>
          </div>
          <p class="legend-hint">{{ t('dashboard.blockedHint') }}</p>
        </template>
      </div>

      <!-- 按小时明细 -->
      <div class="card card--pad">
        <div class="card-head">
          <h2 class="card-title">{{ t('dashboard.hourly') }}</h2>
        </div>

        <div v-if="hourlyRows.length === 0" class="empty">{{ t('common.empty') }}</div>
        <div v-else class="hourly-wrap">
          <table class="hourly">
            <thead>
              <tr>
                <th>{{ t('dashboard.hour') }}</th>
                <th class="num">{{ t('dashboard.count') }}</th>
                <th class="num">{{ t('dashboard.matched') }}</th>
                <th class="num">P95</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in hourlyRows"
                :key="row.hour"
                class="hourly-row"
                :title="t('dashboard.jumpTrafficHint')"
                @click="openHour(row.hour)"
              >
                <td class="mono">{{ row.label }}</td>
                <td class="num mono">{{ row.total }}</td>
                <td class="num mono">{{ row.matched }}</td>
                <td class="num mono">{{ row.p95 }}<span class="muted">ms</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Top 路径 -->
    <div class="card card--pad top-card">
      <div class="card-head">
        <h2 class="card-title">{{ t('dashboard.topPaths') }}</h2>
      </div>

      <div v-if="topPaths.length === 0" class="empty">{{ t('common.empty') }}</div>
      <div v-else>
        <div
          v-for="(p, i) in topPaths"
          :key="p.path"
          class="bar-row"
          role="button"
          :title="t('dashboard.topPathsHint')"
          @click="openPathHistory(p.path)"
        >
          <div class="grow">
            <div class="row">
              <span class="rank mono">{{ String(i + 1).padStart(2, '0') }}</span>
              <span class="path mono ellipsis" :title="p.route || p.path">{{ p.route || p.path }}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" :style="{ width: `${Math.max(2, (p.count / topMax) * 100)}%` }"></div>
            </div>
          </div>
          <div class="count mono">
            {{ p.count }}
            <span class="muted">{{ Math.round((p.count / Math.max(1, stats?.total ?? 1)) * 1000) / 10 }}%</span>
          </div>
        </div>
      </div>
    </div>
    </template>

    <!-- ============ Tab 2：统计（分布与排行） ============ -->
    <template v-else>
      <!-- 关键指标：与概览同源，但换成一屏看全的紧凑卡片 -->
      <div class="stat-grid">
        <div class="stat-card">
          <div class="label">{{ t('dashboard.totalRequests') }}</div>
          <div class="stat-value">{{ stats?.total ?? '—' }}</div>
          <div class="stat-foot mono">{{ t('dashboard.matched') }} {{ stats?.matched ?? 0 }}</div>
        </div>
        <div class="stat-card">
          <div class="label">{{ t('dashboard.matchRate') }}</div>
          <div class="stat-value">{{ hitRate }}<small>%</small></div>
          <div class="stat-foot mono">{{ t('dashboard.hit') }} {{ stats?.matched ?? 0 }}</div>
        </div>
        <div class="stat-card">
          <div class="label">{{ t('dashboard.avgLatency') }}</div>
          <div class="stat-value">{{ avgLatency }}<small>ms</small></div>
          <div class="stat-foot mono">P50 {{ p50 }} · P95 {{ p95 }} · P99 {{ p99 }}</div>
        </div>
        <div class="stat-card">
          <div class="label">{{ t('dashboard.errors') }}</div>
          <div class="stat-value">
            <template v-if="stats && !stats.errorRateReady">{{ t('dashboard.insufficientSamples') }}</template>
            <template v-else>{{ errorRatePct }}<small>%</small></template>
          </div>
          <div class="stat-foot mono">{{ t('dashboard.throughput') }} {{ throughput }} req/s</div>
        </div>
      </div>

      <div class="grid-2">
        <!-- 请求方法分布 -->
        <div class="card card--pad">
          <div class="card-head">
            <h2 class="card-title">{{ t('dashboard.methodDist') }}</h2>
            <span class="mono muted">{{ stats?.total ?? 0 }} {{ t('dashboard.requestsUnit') }}</span>
          </div>
          <div v-if="byMethod.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else>
            <div
              v-for="m in byMethod"
              :key="m.method"
              class="bar-row"
              role="button"
              :title="t('dashboard.jumpTrafficHint')"
              @click="openMethod(m.method)"
            >
              <div class="grow">
                <div class="row">
                  <span class="path mono">{{ m.method }}</span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill" :style="{ width: `${Math.max(2, (m.count / methodMax) * 100)}%` }"></div>
                </div>
              </div>
              <div class="count mono">
                {{ m.count }}
                <span class="muted">{{ pctOf(m.count, stats?.total ?? 0) }}%</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 状态码精确分布 -->
        <div class="card card--pad">
          <div class="card-head">
            <h2 class="card-title">{{ t('dashboard.statusDist') }}</h2>
          </div>
          <div v-if="byStatus.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else>
            <div
              v-for="st in byStatus"
              :key="st.status"
              class="bar-row"
              role="button"
              :title="t('dashboard.jumpTrafficHint')"
              @click="openStatus(st.status)"
            >
              <div class="grow">
                <div class="row">
                  <i class="dot" :class="statusCls(st.status)"></i>
                  <span class="path mono">{{ st.status === 999 ? t('common.accessDenied') : st.status }}</span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill" :class="statusCls(st.status)" :style="{ width: `${Math.max(2, (st.count / statusMax) * 100)}%` }"></div>
                </div>
              </div>
              <div class="count mono">
                {{ st.count }}
                <span class="muted">{{ pctOf(st.count, stats?.total ?? 0) }}%</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="grid-2">
        <!-- 命中规则排行 -->
        <div class="card card--pad">
          <div class="card-head">
            <h2 class="card-title">{{ t('dashboard.topRules') }}</h2>
          </div>
          <div v-if="topRules.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else>
            <div
              v-for="(r, i) in topRules"
              :key="r.ruleId"
              class="bar-row"
              role="button"
              :title="t('dashboard.topRulesHint')"
              @click="openRule(r.ruleId)"
            >
              <div class="grow">
                <div class="row">
                  <span class="rank mono">{{ String(i + 1).padStart(2, '0') }}</span>
                  <span class="path ellipsis">{{ r.name || t('dashboard.ruleDeleted') }}</span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill" :style="{ width: `${Math.max(2, (r.count / ruleMax) * 100)}%` }"></div>
                </div>
              </div>
              <div class="count mono">
                {{ r.count }}
                <span class="muted">{{ pctOf(r.count, stats?.matched ?? 0) }}%</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Top 路径（统计页也放一份，方便一屏对比） -->
        <div class="card card--pad">
          <div class="card-head">
            <h2 class="card-title">{{ t('dashboard.topPaths') }}</h2>
          </div>
          <div v-if="topPaths.length === 0" class="empty">{{ t('common.empty') }}</div>
          <div v-else>
            <div
              v-for="(p, i) in topPaths"
              :key="p.path"
              class="bar-row"
              role="button"
              :title="t('dashboard.topPathsHint')"
              @click="openPathHistory(p.path)"
            >
              <div class="grow">
                <div class="row">
                  <span class="rank mono">{{ String(i + 1).padStart(2, '0') }}</span>
                  <span class="path mono ellipsis" :title="p.route || p.path">{{ p.route || p.path }}</span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill" :style="{ width: `${Math.max(2, (p.count / topMax) * 100)}%` }"></div>
                </div>
              </div>
              <div class="count mono">
                {{ p.count }}
                <span class="muted">{{ pctOf(p.count, stats?.total ?? 0) }}%</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 按小时明细（统计页保留完整表格，方便逐小时核对） -->
      <div class="card card--pad">
        <div class="card-head">
          <h2 class="card-title">{{ t('dashboard.hourly') }}</h2>
        </div>
        <div v-if="hourlyRows.length === 0" class="empty">{{ t('common.empty') }}</div>
        <div v-else class="hourly-wrap">
          <table class="hourly">
            <thead>
              <tr>
                <th>{{ t('dashboard.hour') }}</th>
                <th class="num">{{ t('dashboard.count') }}</th>
                <th class="num">{{ t('dashboard.matched') }}</th>
                <th class="num">P95</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in hourlyRows"
                :key="row.hour"
                class="hourly-row"
                :title="t('dashboard.jumpTrafficHint')"
                @click="openHour(row.hour)"
              >
                <td class="mono">{{ row.label }}</td>
                <td class="num mono">{{ row.total }}</td>
                <td class="num mono">{{ row.matched }}</td>
                <td class="num mono">{{ row.p95 }}<span class="muted">ms</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* v0.11.8.1：概览容器过于紧凑——统一放宽块间距与卡片内边距（仅作用于本页，不影响全局卡片） */
.dashboard {
  display: flex;
  flex-direction: column;
  gap: var(--sp-5);
}
.dashboard > .stat-grid,
.dashboard > .card,
.dashboard > .grid-2 {
  margin: 0;
}
.dashboard :deep(.stat-card) {
  padding: var(--sp-6) var(--sp-6);
}
.dashboard .traffic-card,
.dashboard .chart-card {
  gap: var(--sp-6);
}
.err {
  margin-bottom: 16px;
  color: var(--bad);
  font-size: var(--text-sm);
}
.live {
  font-size: var(--text-2xs);
  letter-spacing: 0.04em;
}
/* v2.0.0-a14：间距统一交给 .dashboard 的 flex gap 管理，
   移除这里与 gap 叠加的 margin（原来卡片间距 = 20px gap + 16px margin，忽大忽小）。 */
.chart-card {
  margin-top: 0;
  margin-bottom: 0;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-4);
  margin-bottom: 0;
}
.legend {
  display: flex;
  gap: var(--sp-4);
  margin-top: 6px;
  font-size: var(--text-xs);
  color: var(--muted);
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  flex: none;
}
.dot--accent {
  background: var(--accent);
}
.dot--ok {
  background: var(--ok);
}

/* ---------- 状态码分布 ---------- */
.status-bar {
  display: flex;
  width: 100%;
  height: 12px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--line-soft);
}
.status-seg {
  height: 100%;
  transition: width 0.3s ease;
  /* v0.11.7：色段改成按钮（点击跳流量页），清掉原生按钮外观 */
  appearance: none;
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 2px;
  cursor: pointer;
}
.status-seg:hover {
  filter: brightness(1.12);
}
/* 图例圆点与色段同色：dot 复用 seg--* 类，背景色必须两类都给，否则暗色下圆点隐形 */
.dot.seg--2xx {
  background: var(--ok);
}
.dot.seg--3xx {
  background: var(--accent);
}
.dot.seg--4xx {
  background: var(--warn);
}
.dot.seg--5xx {
  background: var(--bad);
}
.dot.seg--blocked {
  background: var(--muted);
}
.status-seg.seg--2xx {
  background: var(--ok);
}
.status-seg.seg--3xx {
  background: var(--accent);
}
.status-seg.seg--4xx {
  background: var(--warn);
}
.status-seg.seg--5xx {
  background: var(--bad);
}
.status-seg.seg--blocked {
  background: var(--muted);
}
.legend-hint {
  margin: 10px 0 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--muted);
}
.status-legend {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-2) var(--sp-4);
  margin-top: 14px;
  font-size: var(--text-sm);
}
.status-item {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  color: var(--ink-2);
  /* v0.11.7：图例项改成按钮（点击跳流量页） */
  appearance: none;
  border: 0;
  background: transparent;
  padding: 2px var(--sp-1);
  border-radius: 6px;
  font-family: inherit;
  font-size: inherit;
  text-align: left;
  cursor: pointer;
}
.status-item:hover {
  background: var(--surface-2, rgba(0, 0, 0, 0.04));
}
.status-item b {
  font-weight: 600;
}

/* ---------- 按小时明细 ---------- */
.hourly-wrap {
  max-height: 260px;
  overflow-y: auto;
  border-radius: var(--ctl-radius);
  border: 1px solid var(--line-soft);
}
.hourly {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.hourly th,
.hourly td {
  padding: var(--sp-2) var(--sp-3);
  text-align: left;
  border-bottom: 1px solid var(--line-soft);
  white-space: nowrap;
}
.hourly thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface);
  color: var(--muted);
  font-weight: 600;
  font-size: var(--text-xs);
}
.hourly tbody tr:last-child td {
  border-bottom: 0;
}
/* v0.11.7：按小时明细整行可点（跳该小时流量） */
.hourly-row {
  cursor: pointer;
  transition: background 0.15s ease;
}
.hourly-row:hover {
  background: var(--surface-2, rgba(0, 0, 0, 0.04));
}
.num {
  text-align: right;
}

.top-card {
  margin-bottom: 8px;
}
/* Top 路径整行可点击：跳流量页按路径看历史 */
.bar-row {
  cursor: pointer;
  border-radius: var(--ctl-radius);
  transition: background 0.15s ease;
}
.bar-row:hover {
  background: var(--surface-2, rgba(0, 0, 0, 0.04));
}
.rank {
  font-size: var(--text-xs);
  color: var(--muted);
  width: 18px;
}
.path {
  font-size: var(--text-sm);
  color: var(--ink);
}
.count {
  font-size: var(--text-sm);
  text-align: right;
}
.count .muted {
  display: block;
  font-size: var(--text-xs);
  margin-top: 2px;
}

/* ---------------- v0.11.6 流量消耗卡（数值 + 按小时条形图） ---------------- */
.traffic-card {
  display: grid;
  grid-template-columns: minmax(220px, 300px) minmax(0, 1fr);
  gap: var(--sp-5);
  align-items: stretch;
  margin-bottom: 16px;
}
.traffic-side {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-right: 1px solid var(--line-soft);
  padding-right: var(--sp-5);
}
.traffic-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  margin-bottom: 4px;
}
.traffic-head .card-title {
  margin: 0;
  white-space: nowrap;
}
/* 统计口径单独一行，不再和单位切换抢宽度 */
.traffic-foot {
  font-size: var(--text-xs);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.seg--unit {
  flex: none;
}
.seg--unit > button {
  min-width: 40px;
  font-size: var(--text-xs);
}
.traffic-value {
  font-size: var(--text-huge);
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.15;
  color: var(--ink);
  margin: 6px 0 2px;
}
.traffic-value small {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--muted);
  margin-left: 5px;
  letter-spacing: 0;
}
.traffic-legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-4);
  margin-top: auto;
  padding-top: var(--sp-3);
  font-size: var(--text-xs);
  color: var(--muted);
}
.tlegend {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
}
.tlegend b {
  color: var(--ink-2);
  font-weight: 600;
}
.tlegend-dot {
  width: 8px;
  height: 8px;
  border-radius: 3px;
  flex: none;
}
.tlegend-dot--in {
  background: var(--accent);
}
.tlegend-dot--out {
  background: var(--ok);
}
.traffic-chart {
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}
.traffic-empty {
  display: grid;
  place-items: center;
  min-height: 132px;
}
.tbars {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 148px;
  padding-top: var(--sp-2);
}
.tbar {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  height: 100%;
  /* v0.11.7：柱子改成按钮（点击跳该小时的流量） */
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  font-family: inherit;
  cursor: pointer;
}
.tbar:hover .tbar-track {
  background: linear-gradient(to top, var(--line), transparent 70%);
}
.tbar-track {
  flex: 1;
  display: flex;
  align-items: flex-end;
  border-radius: 4px;
  background: linear-gradient(to top, var(--line-soft), transparent 70%);
  overflow: hidden;
}
.tbar-stack {
  width: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  border-radius: 4px 4px 2px 2px;
  overflow: hidden;
  transition: height 0.35s ease;
}
.tbar-seg {
  width: 100%;
  transition: height 0.35s ease;
}
.tbar-seg--in {
  background: var(--accent);
  opacity: 0.55;
}
.tbar-seg--out {
  background: var(--ok);
  opacity: 0.85;
}
.tbar:hover .tbar-seg--in {
  opacity: 0.85;
}
.tbar:hover .tbar-seg--out {
  opacity: 1;
}
.tbar-x {
  height: 16px;
  line-height: 16px;
  text-align: center;
  font-size: var(--text-2xs);
  color: var(--muted);
  white-space: nowrap;
}

@media (max-width: 899px) {
  .dashboard {
    gap: var(--sp-4);
  }
  .dashboard :deep(.stat-card) {
    padding: var(--sp-5) var(--sp-5);
  }
  .grid-2 {
    grid-template-columns: 1fr;
    gap: var(--sp-4);
  }
  .traffic-card {
    grid-template-columns: 1fr;
    gap: var(--sp-3);
  }
  .traffic-side {
    border-right: 0;
    padding-right: 0;
    border-bottom: 1px solid var(--line-soft);
    padding-bottom: var(--sp-3);
  }
  .traffic-legend {
    margin-top: 8px;
    padding-top: 0;
  }
  .tbars {
    height: 120px;
    gap: 2px;
  }
}
</style>
