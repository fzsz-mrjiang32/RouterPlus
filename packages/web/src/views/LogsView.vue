<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { NButton, NSelect, NSwitch } from 'naive-ui';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { gql } from '../api';
import { t } from '../i18n';
import { formatCompactTime, formatTime } from '../utils/time';
import { useVisibilityPoll } from '../composables/useVisibilityPoll';

/**
 * v0.11.6：内嵌在「设置」里时由外层页头负责标题，避免出现两个页头。
 */
defineProps<{ embedded?: boolean }>();

interface LogRow {
  seq: number;
  ts: string;
  level: string;
  text: string;
}

const LOG_FIELDS = `seq ts level text`;
const levels = ['all', 'error', 'warn', 'info', 'log', 'debug'];
const level = ref('all');
const rows = ref<LogRow[]>([]);
const loading = ref(false);
const auto = ref(true);
const follow = ref(true);
const lastSeq = ref(0);
const box = ref<HTMLDivElement | null>(null);

const filteredLabel = computed(() => (level.value === 'all' ? t('logs.all') : level.value.toUpperCase()));
const levelOptions = computed(() =>
  levels.map((lv) => ({ value: lv, label: lv === 'all' ? t('logs.all') : lv.toUpperCase() })),
);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ consoleLogs: { items: LogRow[]; total: number; lastSeq: number } }>(
      `query($limit: Int, $level: String) { consoleLogs(limit: $limit, level: $level) { total lastSeq items { ${LOG_FIELDS} } } }`,
      { limit: 500, level: level.value === 'all' ? null : level.value },
    );
    rows.value = data.consoleLogs.items;
    lastSeq.value = data.consoleLogs.lastSeq;
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

/** 增量：只拉新行，避免整页重排 */
async function pullNew(): Promise<void> {
  if (loading.value || !auto.value) return;
  if (document.visibilityState === 'hidden') return;
  try {
    const data = await gql<{ consoleLogsSince: LogRow[] }>(
      `query($after: Int!, $limit: Int) { consoleLogsSince(afterSeq: $after, limit: $limit) { ${LOG_FIELDS} } }`,
      { after: lastSeq.value, limit: 300 },
    );
    const fresh = data.consoleLogsSince;
    if (fresh.length === 0) return;
    lastSeq.value = fresh[fresh.length - 1].seq;
    const visible = level.value === 'all' ? fresh : fresh.filter((r) => r.level === level.value);
    if (visible.length === 0) return;
    const merged = [...visible.reverse(), ...rows.value];
    rows.value = merged.slice(0, 800);
    if (follow.value) scrollToBottom();
  } catch {
    /* 增量失败静默，下一秒再试 */
  }
}

function scrollToBottom(): void {
  requestAnimationFrame(() => {
    if (box.value) box.value.scrollTop = 0;
  });
}

function levelClass(lv: string): string {
  if (lv === 'error') return 'lv-error';
  if (lv === 'warn') return 'lv-warn';
  if (lv === 'debug') return 'lv-debug';
  return '';
}

const logPoll = useVisibilityPoll(() => pullNew(), 3000);
onMounted(async () => {
  await load();
  logPoll.start();
});
watch(level, () => void load());
</script>

<template>
  <div>
    <PageHeader v-if="!embedded" :title="t('logs.title')" :subtitle="t('logs.subtitle')">
      <template #actions>
        <NButton :loading="loading" @click="load"><span class="btn-ico"><LucideIcon name="refresh-cw" :size="14" /></span>{{ t('common.refresh') }}</NButton>
      </template>
    </PageHeader>

    <div class="log-bar card">
      <NSelect v-model:value="level" :options="levelOptions" class="lv-select" />
      <span class="tag">{{ filteredLabel }}</span>
      <span class="grow"></span>
      <NButton v-if="embedded" size="small" :loading="loading" @click="load">
        <span class="btn-ico"><LucideIcon name="refresh-cw" :size="14" /></span>{{ t('common.refresh') }}
      </NButton>
      <label class="sw">
        <NSwitch v-model:value="auto" size="small" />
        <span>{{ t('logs.autoRefresh') }}</span>
      </label>
      <label class="sw">
        <NSwitch v-model:value="follow" size="small" />
        <span>{{ t('logs.follow') }}</span>
      </label>
    </div>

    <div ref="box" class="log-box card" v-loading="loading">
      <div v-if="rows.length === 0 && !loading" class="empty">{{ level === 'all' ? t('logs.empty') : t('logs.filterEmpty') }}</div>
      <div v-for="row in rows" :key="row.seq" class="log-line" :class="levelClass(row.level)">
        <span class="mono log-ts" :title="formatTime(row.ts)">{{ formatCompactTime(row.ts) }}</span>
        <span class="mono log-lv">{{ row.level.toUpperCase() }}</span>
        <span class="mono log-text">{{ row.text }}</span>
      </div>
    </div>

    <div class="hint">{{ t('logs.clearHint') }}</div>
  </div>
</template>

<style scoped>
.log-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-3);
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.lv-select {
  width: 130px;
}
.sw {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.tag {
  font-size: var(--text-2xs);
  padding: 2px var(--sp-2);
  border-radius: 999px;
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--muted);
}
.log-box {
  height: min(62vh, 620px);
  overflow: auto;
  padding: var(--sp-2) 0;
  background: #0b1220;
  border-color: #1c2740;
  color: #cbd5e1;
}
.log-line {
  display: grid;
  /* v2.0.0-a11：时间列容纳紧凑格式 MM-DD HH:mm:ss（14 字符等宽约 101px），
     配合 gap 彻底消除原先 19 字符完整时间 nowrap 溢出压到等级列的重合问题。 */
  grid-template-columns: 104px 56px minmax(0, 1fr);
  gap: var(--sp-3);
  padding: 2px var(--sp-4);
  font-size: var(--text-sm);
  line-height: 1.55;
  border-left: 2px solid transparent;
}
.log-line:hover {
  background: rgba(148, 163, 184, 0.08);
}
.log-ts {
  color: #64748b;
  white-space: nowrap;
}
.log-lv {
  color: #94a3b8;
  font-size: var(--text-2xs);
  padding-top: 1px;
}
.log-text {
  white-space: pre-wrap;
  word-break: break-word;
}
.lv-error {
  border-left-color: #ef4444;
  background: rgba(239, 68, 68, 0.07);
}
.lv-error .log-lv {
  color: #f87171;
}
.lv-warn {
  border-left-color: #f59e0b;
}
.lv-warn .log-lv {
  color: #fbbf24;
}
.lv-debug .log-text {
  color: #64748b;
}
.hint {
  margin-top: 10px;
  font-size: var(--text-xs);
  color: var(--muted);
}
@media (max-width: 640px) {
  .log-line {
    grid-template-columns: 1fr;
    gap: 2px;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid rgba(148, 163, 184, 0.12);
  }
  .log-lv {
    display: none;
  }
}
</style>
