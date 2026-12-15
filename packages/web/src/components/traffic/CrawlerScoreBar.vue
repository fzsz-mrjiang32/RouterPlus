<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NButton, NInput, NModal, NRadio, NRadioGroup } from 'naive-ui';
import { ElMessage } from '../../ui/feedback';
import LucideIcon from '../LucideIcon.vue';
import CrawlerRadarChart from './CrawlerRadarChart.vue';
import {
  addCrawlerPathMark,
  fetchCrawlerPathMarks,
  markTrafficCrawler,
  removeCrawlerPathMark,
} from '../../api';
import { t } from '../../i18n';
import {
  crawlerRadarPoints,
  parseCrawlerHits,
  type CrawlerDimensionKey,
} from '../../utils/crawler-radar';
import type { CrawlerHits, CrawlerLabel, CrawlerPathMark, TrafficRow } from '../../types';

/** 顶部常驻的爬虫特征度条：0–100 分数 + 高/中/低 + 七维依据 + 蜘蛛图 + 手动标记入口。 */
const props = defineProps<{ row: TrafficRow }>();
const emit = defineEmits<{ changed: [] }>();

const hits = computed<CrawlerHits>(() => parseCrawlerHits(props.row.crawlerHits));
const radarPoints = computed(() => crawlerRadarPoints(hits.value));

const score = computed(() => {
  const n = props.row.crawlerScore;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
});

const label = computed<CrawlerLabel>(() => {
  const raw = props.row.crawlerLabel;
  return raw === 'high' || raw === 'medium' || raw === 'low' ? raw : 'low';
});

const labelClass = computed(() => `crawler-bar--${label.value}`);

interface DimensionView {
  key: CrawlerDimensionKey;
  labelKey: string;
  /** 维度说明（hover 展示，zh/en 成对） */
  descKey: string;
  hit: boolean;
  evidence: string;
  score: number;
  weight: number;
}

/** 七维明细（含每维得分/权重），顺序与后端 CRAWLER_WEIGHTS 一致 */
const dimensions = computed<DimensionView[]>(() =>
  radarPoints.value.map((point) => ({
    key: point.key,
    labelKey: point.labelKey,
    descKey: `crawler.dim.${point.key}Desc`,
    hit: point.hit,
    evidence: point.evidence || t('common.none'),
    score: point.score,
    weight: point.weight,
  })),
);

const evidenceOpen = ref(false);
const marksOpen = ref(false);
const marks = ref<CrawlerPathMark[]>([]);
const marksLoading = ref(false);

async function loadMarks(): Promise<void> {
  marksLoading.value = true;
  try {
    marks.value = await fetchCrawlerPathMarks();
  } catch {
    marks.value = [];
  } finally {
    marksLoading.value = false;
  }
}

function toggleEvidence(): void {
  evidenceOpen.value = !evidenceOpen.value;
  if (evidenceOpen.value && marks.value.length === 0 && !marksLoading.value) void loadMarks();
}

/** 手动标记路径：预填当前请求路径，matchType 默认前缀（更常用且无 ReDoS 风险）。 */
const markDialogOpen = ref(false);
const markPath = ref('');
const markType = ref<'exact' | 'prefix'>('prefix');
const markSaving = ref(false);

function openMarkDialog(): void {
  markPath.value = props.row.path ? `/${props.row.path.replace(/^\/+/, '')}` : '';
  markType.value = 'prefix';
  markDialogOpen.value = true;
}

async function submitMark(): Promise<void> {
  const path = markPath.value.trim();
  if (!path || path.length > 200) {
    ElMessage.warning(t('crawler.invalidPath'));
    return;
  }
  markSaving.value = true;
  try {
    await addCrawlerPathMark(path, markType.value);
    markDialogOpen.value = false;
    ElMessage.success(t('crawler.markDone'));
    await loadMarks();
    emit('changed');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    markSaving.value = false;
  }
}

async function markTraffic(): Promise<void> {
  try {
    await markTrafficCrawler(props.row.id);
    ElMessage.success(t('crawler.markDone'));
    emit('changed');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

async function removeMark(id: string): Promise<void> {
  try {
    await removeCrawlerPathMark(id);
    marks.value = marks.value.filter((m) => m.id !== id);
    emit('changed');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

watch(
  () => props.row?.id,
  () => {
    evidenceOpen.value = false;
    markDialogOpen.value = false;
  },
);
</script>

<template>
  <section class="crawler-bar" :class="labelClass">
    <div class="crawler-top">
      <span class="crawler-title">{{ t('crawler.title') }}</span>
      <span class="crawler-score mono">{{ score }}</span>
      <div class="crawler-track" role="presentation">
        <div class="crawler-fill" :style="{ width: `${score}%` }"></div>
      </div>
      <span class="crawler-badge">{{ t(`crawler.label.${label}`) }}</span>
      <span v-if="row.crawlerManualFlag" class="crawler-badge crawler-badge--manual">{{ t('crawler.manual') }}</span>
      <span class="grow"></span>
      <button class="crawler-link" type="button" @click="openMarkDialog">{{ t('crawler.markPath') }}</button>
      <button class="crawler-link" type="button" @click="toggleEvidence">
        {{ evidenceOpen ? t('crawler.collapse') : t('crawler.expand') }}
        <LucideIcon class="chev" :class="{ open: evidenceOpen }" name="chevron-down" :size="12" />
      </button>
    </div>

    <div v-if="evidenceOpen" class="crawler-detail">
      <div class="crawler-detail-grid">
        <CrawlerRadarChart :points="radarPoints" />
        <div class="dim-list">
          <div v-for="dim in dimensions" :key="dim.key" class="dim-row">
            <span class="dim-name" :title="t(dim.descKey)">
              {{ t(dim.labelKey) }}
              <span class="dim-weight mono">{{ dim.score }}/{{ dim.weight }}</span>
            </span>
            <span class="dim-hit" :class="dim.hit ? 'dim-hit--yes' : 'dim-hit--no'">
              {{ dim.hit ? t('crawler.hit') : t('crawler.miss') }}
            </span>
            <span class="dim-evidence mono">{{ dim.evidence }}</span>
          </div>
        </div>
      </div>

      <div class="marks-head">
        <span class="label">{{ t('crawler.marks') }}</span>
        <span class="grow"></span>
        <button class="crawler-link" type="button" @click="markTraffic">{{ t('crawler.markCurrent') }}</button>
      </div>
      <div v-if="marksLoading" class="mono muted">{{ t('common.loading') }}</div>
      <div v-else-if="marks.length === 0" class="mono muted">{{ t('crawler.emptyMarks') }}</div>
      <div v-else class="mark-list">
        <div v-for="mark in marks" :key="mark.id" class="mark-row">
          <span class="mono mark-path">/{{ mark.path }}</span>
          <span class="pill pill--mono">{{ mark.matchType === 'exact' ? t('crawler.matchExact') : t('crawler.matchPrefix') }}</span>
          <span class="grow"></span>
          <button class="crawler-link" type="button" @click="removeMark(mark.id)">{{ t('crawler.removeMark') }}</button>
        </div>
      </div>
    </div>

    <NModal
      :show="markDialogOpen"
      preset="card"
      :title="t('crawler.markPathTitle')"
      :style="{ width: 'min(380px, 92vw)' }"
      :bordered="false"
      @update:show="markDialogOpen = $event"
    >
      <p class="mark-hint">{{ t('crawler.markPathHint') }}</p>
      <label class="mark-label">{{ t('traffic.path') }}</label>
      <NInput v-model:value="markPath" :placeholder="t('crawler.pathPlaceholder')" maxlength="200" />
      <label class="mark-label">{{ t('crawler.matchType') }}</label>
      <NRadioGroup v-model:value="markType">
        <NRadio value="prefix">{{ t('crawler.matchPrefix') }}</NRadio>
        <NRadio value="exact">{{ t('crawler.matchExact') }}</NRadio>
      </NRadioGroup>
      <template #footer>
        <NButton @click="markDialogOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="markSaving" @click="submitMark">{{ t('common.confirm') }}</NButton>
      </template>
    </NModal>
  </section>
</template>

<style scoped>
.crawler-bar {
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  background: var(--surface);
  padding: var(--sp-3) var(--sp-3);
}
.crawler-top {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.crawler-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--ink);
}
.crawler-score {
  font-size: var(--text-lg);
  font-weight: 700;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.crawler-track {
  flex: 1 1 84px;
  min-width: 60px;
  height: 6px;
  border-radius: 999px;
  background: var(--line-soft);
  overflow: hidden;
}
.crawler-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--ok);
  transition: width 0.2s ease;
}
.crawler-bar--medium .crawler-fill {
  background: var(--warn);
}
.crawler-bar--high .crawler-fill {
  background: var(--bad);
}
.crawler-badge {
  flex: none;
  font-size: var(--text-xs);
  font-weight: 700;
  padding: 2px var(--sp-2);
  border-radius: 999px;
  border: 1px solid currentColor;
  color: var(--ok);
}
.crawler-bar--medium .crawler-badge {
  color: var(--warn);
}
.crawler-bar--high .crawler-badge {
  color: var(--bad);
}
.crawler-badge--manual {
  color: var(--accent);
}
.crawler-link {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-family: inherit;
  font-size: var(--text-xs);
  font-weight: 600;
  padding: 2px 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.crawler-link:hover {
  color: var(--ink);
}
.chev {
  transition: transform 0.18s ease;
}
.chev.open {
  transform: rotate(180deg);
}
.crawler-detail {
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.crawler-detail-grid {
  display: grid;
  grid-template-columns: minmax(0, 42%) minmax(0, 1fr);
  align-items: start;
  gap: var(--sp-3);
}
.dim-list {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.dim-row {
  display: grid;
  grid-template-columns: minmax(82px, 38%) 38px minmax(0, 1fr);
  align-items: baseline;
  gap: var(--sp-2);
}
.dim-weight {
  color: var(--muted);
  font-size: var(--text-2xs);
  margin-left: 4px;
}
.dim-name {
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.dim-hit {
  font-size: var(--text-2xs);
  font-weight: 700;
}
.dim-hit--yes {
  color: var(--bad);
}
.dim-hit--no {
  color: var(--muted);
}
.dim-evidence {
  font-size: var(--text-2xs);
  color: var(--ink-2);
  word-break: break-all;
}
.marks-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-top: 4px;
}
.mark-list {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.mark-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-2);
  border-bottom: 1px solid var(--line-soft);
}
.mark-row:last-child {
  border-bottom: 0;
}
.mark-path {
  font-size: var(--text-xs);
  color: var(--ink-2);
  min-width: 0;
  word-break: break-all;
}
.mark-hint {
  margin: 0 0 12px;
  font-size: var(--text-sm);
  color: var(--muted);
}
.mark-label {
  display: block;
  margin: 10px 0 5px;
  font-size: var(--text-sm);
  color: var(--ink-2);
}
/* 移动端：雷达图在上、七维明细在下，360px 可用 */
@media (max-width: 720px) {
  .crawler-detail-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--sp-2);
  }
}
@media (max-width: 420px) {
  .dim-row {
    grid-template-columns: minmax(72px, 38%) 36px minmax(0, 1fr);
    gap: var(--sp-1);
  }
  .dim-name {
    font-size: var(--text-xs);
  }
  .dim-evidence {
    font-size: var(--text-2xs);
  }
}
</style>
