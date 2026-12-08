<script setup lang="ts">
/**
 * 统计管理（F5.1 / Q13）：按时间点清空历史响应。
 * 范围 = 快捷时间点 / 全部 / 手动时间之前；模式 = 物理删除 / 仅清响应体。
 * 必须先查影响条数，再二次确认。
 */
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import PageHeader from '../components/PageHeader.vue';
import { clearAllStats, clearTrafficResponses, countTrafficToClear } from '../api';
import { t } from '../i18n';
import type { ClearTrafficInput } from '../types';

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
    <PageHeader :title="t('stats.title')" :subtitle="t('stats.subtitle')" />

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
.panel {
  padding: 18px;
}
.panel-title {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
}
.hint {
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}
.field {
  margin-top: 18px;
}
.label {
  margin-bottom: 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}
.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.chip {
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  font-size: 12px;
  padding: 7px 13px;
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
  gap: 6px;
  margin-top: 10px;
}
.custom-time input {
  width: 100%;
  max-width: 320px;
  padding: 9px 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--field);
  color: var(--ink);
  font-family: var(--font);
  font-size: 13px;
}
.modes {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.mode {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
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
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}
.mode .hint {
  margin: 0;
}
.impact {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 18px;
}
.actions {
  margin-top: 18px;
  padding-top: 16px;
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
  gap: 10px;
  margin-top: 14px;
}
.opt {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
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
