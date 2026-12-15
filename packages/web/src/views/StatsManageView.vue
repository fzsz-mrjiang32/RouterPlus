<script setup lang="ts">
/**
 * 统计管理（F5.1 / Q13）：按时间点清空历史响应。
 * 范围 = 快捷时间点 / 全部 / 手动时间之前；模式 = 物理删除 / 仅清响应体。
 * 必须先查影响条数，再二次确认。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import PageHeader from '../components/PageHeader.vue';
import { clearAllStats, clearTrafficResponses, countTrafficToClear, fetchDatabaseSizes } from '../api';
import { t } from '../i18n';
import type { ClearTrafficInput, DbSizeInfo } from '../types';

/**
 * v0.11.6：内嵌在「设置」里时由外层页头负责标题，避免出现两个页头。
 */
defineProps<{ embedded?: boolean }>();

type RangeKind = '1d' | '7d' | 'custom' | 'all';

const RANGES: Array<{ value: RangeKind; labelKey: string }> = [
  { value: '1d', labelKey: 'stats.quick1d' },
  { value: '7d', labelKey: 'stats.quick7d' },
  { value: 'all', labelKey: 'stats.all' },
  { value: 'custom', labelKey: 'stats.custom' },
];

const rangeKind = ref<RangeKind>('1d');
const customTime = ref('');
const mode = ref<'delete' | 'clear_body'>('delete');
const impact = ref<number | null>(null);
const checking = ref(false);
const clearing = ref(false);

function rangeLabel(): string {
  const item = RANGES.find((r) => r.value === rangeKind.value);
  return item ? t(item.labelKey) : t('common.none');
}

function modeLabel(): string {
  return mode.value === 'delete' ? t('stats.modeDelete') : t('stats.modeClearBody');
}

const input = computed<ClearTrafficInput>(() => {
  if (rangeKind.value === 'all') return { mode: mode.value, all: true, before: null };
  if (rangeKind.value === 'custom') {
    const ts = customTime.value ? new Date(customTime.value).getTime() : NaN;
    return { mode: mode.value, before: Number.isFinite(ts) ? new Date(ts).toISOString() : null, all: false };
  }
  const days = rangeKind.value === '7d' ? 7 : 1;
  return {
    mode: mode.value,
    before: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
    all: false,
  };
});

watch([rangeKind, customTime, mode], () => {
  impact.value = null;
});

async function checkImpact(): Promise<void> {
  if (rangeKind.value === 'custom' && !customTime.value) {
    ElMessage.warning(t('stats.needRange'));
    return;
  }
  checking.value = true;
  try {
    impact.value = await countTrafficToClear(input.value);
  } catch (e) {
    impact.value = null;
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    checking.value = false;
  }
}

async function clear(): Promise<void> {
  if (impact.value === null) {
    ElMessage.warning(t('stats.needRange'));
    return;
  }
  try {
    await ElMessageBox.confirm(
      t('stats.confirmText', { mode: modeLabel(), range: rangeLabel(), n: impact.value }),
      t('stats.confirmTitle'),
      { type: 'warning', confirmButtonText: t('stats.confirmBtn'), cancelButtonText: t('common.cancel') },
    );
  } catch {
    return;
  }
  clearing.value = true;
  try {
    const result = await clearTrafficResponses(input.value);
    ElMessage.success(t('stats.done', { n: result.count }));
    impact.value = null;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    clearing.value = false;
  }
}

/* ---------------- 清空全部统计（quickfix）：运行时表必清，敏感清单/审计/标记可选 ---------------- */
const clearBannedIps = ref(false);
const clearBannedDevices = ref(false);
const clearAuditLogs = ref(false);
const clearCrawlerMarks = ref(false);
/* ---------------- 数据库大小饼图 ---------------- */
const DB_UNITS = ['B', 'KB', 'MB', 'GB'] as const;
type DbUnit = (typeof DB_UNITS)[number];
const DB_COLORS = ['#409eff', '#67c23a', '#e6a23c', '#f56c6c', '#909399', '#9b59b6', '#17a2b8', '#d4a373', '#8c8c8c'];

const dbInfo = ref<DbSizeInfo | null>(null);
const dbUnit = ref<DbUnit>('MB');
const dbLoading = ref(false);
const dbError = ref('');

async function loadDbSizes(): Promise<void> {
  dbLoading.value = true;
  dbError.value = '';
  try {
    dbInfo.value = await fetchDatabaseSizes();
  } catch (e) {
    dbError.value = e instanceof Error ? e.message : t('stats.dbLoadFailed');
  } finally {
    dbLoading.value = false;
  }
}
onMounted(() => { void loadDbSizes(); });

function scaledBytes(bytes: number): number {
  return bytes / 1024 ** DB_UNITS.indexOf(dbUnit.value);
}

function fmtBytes(bytes: number): string {
  const v = scaledBytes(bytes);
  return `${v.toFixed(Math.abs(v) >= 100 ? 1 : 2)} ${dbUnit.value}`;
}

const dbSegments = computed(() => {
  const info = dbInfo.value;
  if (!info) return [];
  const raw = info.rows.slice(0, 8).map((r) => ({ label: r.label, bytes: r.bytes }));
  if (info.otherBytes > 0) raw.push({ label: t('stats.dbOther'), bytes: info.otherBytes });
  const total = info.totalBytes || raw.reduce((n, s) => n + s.bytes, 0);
  if (total <= 0) return [];
  let acc = 0;
  return raw
    .filter((s) => s.bytes > 0)
    .map((s, i) => {
      const start = (acc / total) * 100;
      acc += s.bytes;
      const end = (acc / total) * 100;
      return {
        ...s,
        color: DB_COLORS[i % DB_COLORS.length],
        pct: `${((s.bytes / total) * 100).toFixed(1)}%`,
        css: `${DB_COLORS[i % DB_COLORS.length]} ${start.toFixed(3)}% ${end.toFixed(3)}%`,
      };
    });
});

const dbPieStyle = computed(() => ({
  background: dbSegments.value.length
    ? `conic-gradient(${dbSegments.value.map((s) => s.css).join(', ')})`
    : 'var(--line)',
}));

const clearingAll = ref(false);

const CLEAR_WORD = '清空';

async function clearEverything(): Promise<void> {
  // 第一次确认：列明范围
  try {
    await ElMessageBox.confirm(
      t('stats.clearAllConfirm'),
      t('stats.clearAllTitle'),
      { type: 'warning', confirmButtonText: t('stats.clearAllBtn'), cancelButtonText: t('common.cancel') },
    );
  } catch {
    return;
  }
  // 第二次确认：输入「清空」防误触
  let word = '';
  try {
    word = await ElMessageBox.prompt(t('stats.clearAllPrompt', { word: CLEAR_WORD }), t('stats.clearAllTitle'), {
      type: 'error',
      confirmButtonText: t('stats.clearAllBtn'),
      cancelButtonText: t('common.cancel'),
      inputPattern: new RegExp(`^${CLEAR_WORD}$`),
      inputErrorMessage: t('stats.clearAllPromptErr', { word: CLEAR_WORD }),
    }).then((r) => String(r.value ?? ''));
  } catch {
    return;
  }
  if (word !== CLEAR_WORD) return;
  clearingAll.value = true;
  try {
    const detail = await clearAllStats({
      bannedIps: clearBannedIps.value,
      bannedDevices: clearBannedDevices.value,
      auditLogs: clearAuditLogs.value,
      crawlerMarks: clearCrawlerMarks.value,
    });
    const keys = Object.keys(detail);
    ElMessage.success(t('stats.clearAllDone', { detail: keys.map((k) => `${k}=${detail[k]}`).join(', ') }));
    impact.value = null;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    clearingAll.value = false;
  }
}
</script>

<template>
  <div>
    <PageHeader v-if="!embedded" :title="t('stats.title')" :subtitle="t('stats.subtitle')" />

    <div class="card panel">
      <h2 class="panel-title">{{ t('stats.clearTitle') }}</h2>
      <p class="hint">{{ t('stats.clearDesc') }}</p>

      <div class="field">
        <div class="label">{{ t('stats.rangeLabel') }}</div>
        <div class="chips">
          <button
            v-for="r in RANGES"
            :key="r.value"
            class="chip"
            :class="{ on: rangeKind === r.value }"
            type="button"
            @click="rangeKind = r.value"
          >
            {{ t(r.labelKey) }}
          </button>
        </div>
        <div v-if="rangeKind === 'custom'" class="custom-time">
          <input v-model="customTime" type="datetime-local" :aria-label="t('stats.customTime')" />
          <span class="hint">{{ t('stats.customTime') }}</span>
        </div>
      </div>

      <div class="field">
        <div class="label">{{ t('stats.modeLabel') }}</div>
        <div class="modes">
          <label class="mode" :class="{ on: mode === 'delete' }">
            <input v-model="mode" type="radio" value="delete" />
            <span class="mode-name">{{ t('stats.modeDelete') }}</span>
            <span class="hint">{{ t('stats.modeDeleteHint') }}</span>
          </label>
          <label class="mode" :class="{ on: mode === 'clear_body' }">
            <input v-model="mode" type="radio" value="clear_body" />
            <span class="mode-name">{{ t('stats.modeClearBody') }}</span>
            <span class="hint">{{ t('stats.modeClearBodyHint') }}</span>
          </label>
        </div>
      </div>

      <div class="impact">
        <button class="btn" :disabled="checking || clearing" @click="checkImpact">
          {{ checking ? t('stats.loading') : t('stats.checkImpact') }}
        </button>
        <span v-if="impact !== null" class="pill pill--warn">{{ t('stats.impactCount', { n: impact }) }}</span>
        <span v-else class="hint">{{ t('stats.impactHint') }}</span>
      </div>

      <div class="actions">
        <button class="btn btn--danger" :disabled="impact === null || clearing" @click="clear">
          {{ t('stats.confirmBtn') }}
        </button>
      </div>
    </div>

    <!-- v0.11.2：数据库大小饼图 -->
    <div class="card panel db-panel">
      <div class="db-head">
        <div>
          <h2 class="panel-title">{{ t('stats.dbTitle') }}</h2>
          <p class="hint">{{ t('stats.dbDesc') }}</p>
        </div>
        <div class="db-actions">
          <span class="hint">{{ t('stats.dbUnit') }}</span>
          <button
            v-for="u in DB_UNITS"
            :key="u"
            class="chip"
            :class="{ on: dbUnit === u }"
            type="button"
            @click="dbUnit = u"
          >{{ u }}</button>
          <button class="btn" :disabled="dbLoading" @click="loadDbSizes">{{ dbLoading ? '…' : t('stats.dbRefresh') }}</button>
        </div>
      </div>
      <div v-if="dbInfo" class="db-body">
        <div class="db-pie" :style="dbPieStyle">
          <div class="db-pie-center">
            <strong>{{ fmtBytes(dbInfo.totalBytes) }}</strong>
            <span>{{ t('stats.dbTotal') }}</span>
          </div>
        </div>
        <div class="db-legend">
          <div v-for="seg in dbSegments" :key="seg.label" class="db-legend-row">
            <i :style="{ background: seg.color }"></i>
            <span class="db-legend-name">{{ seg.label }}</span>
            <b>{{ fmtBytes(seg.bytes) }}</b>
            <small>{{ seg.pct }}</small>
          </div>
          <div v-if="!dbSegments.length" class="hint">{{ t('stats.dbEmpty') }}</div>
        </div>
      </div>
      <p v-else class="hint">{{ dbError || t('stats.dbEmpty') }}</p>
    </div>

    <!-- 清空全部统计（quickfix） -->
    <div class="card panel danger-panel">
      <h2 class="panel-title">{{ t('stats.clearAllTitle') }}</h2>
      <p class="hint">{{ t('stats.clearAllDesc') }}</p>

      <div class="opts">
        <label class="opt"><input v-model="clearBannedIps" type="checkbox" /><span>{{ t('stats.clearOptBannedIps') }}</span></label>
        <label class="opt"><input v-model="clearBannedDevices" type="checkbox" /><span>{{ t('stats.clearOptBannedDevices') }}</span></label>
        <label class="opt"><input v-model="clearAuditLogs" type="checkbox" /><span>{{ t('stats.clearOptAuditLogs') }}</span></label>
        <label class="opt"><input v-model="clearCrawlerMarks" type="checkbox" /><span>{{ t('stats.clearOptCrawlerMarks') }}</span></label>
      </div>
      <p class="hint">{{ t('stats.clearAllAlways') }}</p>

      <div class="actions">
        <button class="btn btn--danger" :disabled="clearingAll" @click="clearEverything">
          {{ t('stats.clearAllBtn') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.db-panel { margin-bottom: 16px; }
.db-head { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sp-3); flex-wrap: wrap; }
.db-actions { display: flex; align-items: center; gap: var(--sp-2); }
.db-body { display: flex; align-items: center; gap: var(--sp-7); margin-top: 18px; flex-wrap: wrap; }
.db-pie {
  position: relative;
  width: 180px;
  height: 180px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.db-pie::after {
  content: '';
  position: absolute;
  inset: 34px;
  border-radius: 50%;
  background: var(--surface, #fff);
}
.db-pie-center { position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.db-pie-center strong { font-size: var(--text-lg); color: var(--ink); }
.db-pie-center span { font-size: var(--text-xs); color: var(--muted); }
/* min-width: 0 必须显式写：flex 子项默认 min-width:auto，长名称会把整行撑出容器，
   右侧百分比被卡片裁掉（截图里 52.0% 只剩 52.0）。 */
.db-legend { flex: 1 1 280px; min-width: 0; }
.db-legend-row { display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-1) 0; font-size: var(--text-sm); color: var(--ink); border-bottom: 1px solid var(--line); min-width: 0; }
.db-legend-row i { width: 10px; height: 10px; border-radius: 3px; flex: 0 0 auto; }
.db-legend-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.db-legend-row b { font-variant-numeric: tabular-nums; flex: none; }
.db-legend-row small { flex: 0 0 52px; text-align: right; color: var(--muted); }

.panel {
  padding: var(--sp-4) var(--sp-5);
}
.panel-title {
  margin: 0 0 6px;
  font-size: var(--text-lg);
  font-weight: 700;
  color: var(--ink);
}
.hint {
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--muted);
}
.field {
  margin-top: 18px;
}
.label {
  margin-bottom: 8px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.chips {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.chip {
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  font-size: var(--text-sm);
  padding: var(--sp-2) var(--sp-3);
  cursor: pointer;
}
.chip:hover {
  background: var(--hover-bg);
  border-color: var(--hover-line);
}
.chip.on {
  background: var(--accent-8);
  border-color: var(--accent-40);
  color: var(--accent);
}
.custom-time {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  margin-top: 10px;
}
.custom-time input {
  width: 100%;
  max-width: 320px;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  color: var(--ink);
  font-family: var(--font);
  font-size: var(--text-md);
}
.modes {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-3);
}
.mode {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  padding: var(--sp-3);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--field);
  cursor: pointer;
}
.mode.on {
  border-color: var(--accent-40);
  background: var(--accent-8);
}
.mode input {
  accent-color: var(--accent);
}
.mode-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
}
.mode .hint {
  margin: 0;
}
.impact {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 18px;
}
.actions {
  margin-top: 18px;
  padding-top: var(--sp-4);
  border-top: 1px solid var(--line-soft);
}
@media (max-width: 560px) {
  .modes {
    grid-template-columns: 1fr;
  }
}
.danger-panel {
  border-color: color-mix(in srgb, var(--danger, #d9534f) 35%, var(--line));
  margin-top: 16px;
}
.opts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-3);
  margin-top: 14px;
}
.opt {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: var(--text-sm);
  color: var(--ink-2);
  cursor: pointer;
}
.opt input {
  accent-color: var(--danger, #d9534f);
}
@media (max-width: 560px) {
  .opts {
    grid-template-columns: 1fr;
  }
}
</style>
