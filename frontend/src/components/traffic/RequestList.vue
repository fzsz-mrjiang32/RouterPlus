<script setup lang="ts">
import { NSpin } from 'naive-ui'
import EmptyState from '../EmptyState.vue'
import { formatTime } from '../../utils/format'
import type { TrafficLog } from '../../api'

defineProps<{ rows: TrafficLog[]; loading?: boolean }>()
const emit = defineEmits<{ (e: 'select', row: TrafficLog): void }>()

/** 只展示高分，不判断是否可疑：阈值在设置页运行时可配，这里不写死判定线 */
const BOT_SCORE_DISPLAY_MIN = 80

function statusClass(status: number) {
  if (status >= 500) return 'bad'
  if (status >= 400) return 'warn'
  if (status >= 300) return 'info'
  return 'ok'
}

function shortTime(ts: number) {
  return formatTime(ts).slice(11)
}

</script>

<template>
  <n-spin :show="!!loading">
    <div class="req-list">
      <div class="req-head">
        <span>时间</span><span>请求</span><span>状态</span><span>Host / IP</span><span>耗时</span>
      </div>
      <button
        v-for="row in rows"
        :key="row.id"
        type="button"
        class="req-row"
        @click="emit('select', row)"
      >
        <div class="req-main">
          <span class="req-time mono">{{ shortTime(row.ts) }}</span>
          <span class="req-method" :class="row.method.toLowerCase()">{{ row.method }}</span>
          <span class="req-path mono" :title="row.path">{{ row.path || '/' }}</span>
          <span class="req-status" :class="statusClass(row.status)">{{ row.status }}</span>
        </div>
        <div class="req-meta">
          <span class="mono">{{ row.host }}</span>
          <span class="mono muted">{{ row.ip }}</span>
          <span class="num">{{ row.durationMs }} ms</span>
          <span v-if="row.country" class="chip">{{ row.country }}</span>
          <span v-if="row.asn" class="chip mono">AS{{ row.asn }}</span>
          <span v-if="row.botScore >= BOT_SCORE_DISPLAY_MIN" class="chip">评分 {{ row.botScore }}</span>
          <span v-if="row.cacheStatus === 'hit'" class="chip ok">命中</span>
          <span v-else-if="row.cacheStatus === 'miss'" class="chip">未命中</span>
          <span v-else-if="row.cacheStatus === 'expired'" class="chip warn">缓存过期</span>
          <span v-else class="cache-plain">不走缓存</span>
          <span v-if="row.blocked" class="chip bad">已拦截</span>
        </div>
      </button>
      <EmptyState v-if="!rows.length && !loading" title="这个时间范围内没有流量" />
    </div>
  </n-spin>
</template>

<style scoped>
.req-list { display: flex; flex-direction: column; gap: var(--sp-1); }
.req-head {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) 70px 260px 80px;
  gap: var(--sp-3);
  padding: 0 var(--sp-3);
  font-size: var(--fs-xs);
  color: var(--muted);
}
.req-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid transparent;
  border-radius: var(--r-tile);
  background: var(--surface);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), background var(--dur) var(--ease);
}
.req-row:hover { background: var(--hover); border-color: var(--line-soft); }
.req-main { display: flex; align-items: baseline; gap: var(--sp-2); min-width: 0; }
.req-time { color: var(--muted); font-size: var(--fs-sm); }
.req-method {
  padding: 0 var(--sp-1);
  border-radius: var(--r-ctl-sm);
  background: var(--field);
  color: var(--ink-2);
  font-size: var(--fs-2xs);
  font-weight: 700;
  letter-spacing: 0.02em;
}
.req-method.get { color: var(--brand); }
.req-method.post { color: var(--ok); }
.req-method.delete { color: var(--bad); }
.req-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-md); color: var(--ink); }
.req-status { font-weight: 700; font-variant-numeric: tabular-nums; }
.req-status.ok { color: var(--ok); }
.req-status.warn { color: var(--warn); }
.req-status.bad { color: var(--bad); }
.req-status.info { color: var(--brand); }
.req-meta { display: flex; align-items: center; gap: var(--sp-2); padding-left: 104px; font-size: var(--fs-xs); color: var(--muted); }
.chip { padding: 0 var(--sp-1); border: 1px solid var(--line); border-radius: var(--r-ctl-sm); font-size: var(--fs-2xs); }
.chip.ok { border-color: var(--ok-soft); background: var(--ok-soft); color: var(--ok); }
.chip.warn { border-color: var(--warn-soft); background: var(--warn-soft); color: var(--warn); }
.chip.bad { border-color: var(--bad-soft); background: var(--bad-soft); color: var(--bad); }
.cache-plain { font-size: var(--fs-2xs); }
@media (max-width: 900px) {
  .req-head { display: none; }
  .req-row { border-color: var(--line-soft); background: var(--field); }
  .req-meta { padding-left: 0; flex-wrap: wrap; }
  .req-path { white-space: normal; }
}
</style>
