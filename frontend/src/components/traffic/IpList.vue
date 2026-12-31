<script setup lang="ts">
import { NButton, NSpin } from 'naive-ui'
import { Ban, Eye } from '@lucide/vue'
import EmptyState from '../EmptyState.vue'
import { useUiStore } from '../../stores/ui'
import { formatBytes, formatTime } from '../../utils/format'

export interface IpSummary {
  ip: string
  requests: number
  blocked: number
  bytesIn: number
  bytesOut: number
  firstSeen: number
  lastSeen: number
  hosts: number
}

defineProps<{ rows: IpSummary[]; loading?: boolean }>()
const emit = defineEmits<{ (e: 'ban', ip: string): void; (e: 'view', ip: string): void }>()
const ui = useUiStore()
</script>

<template>
  <n-spin :show="!!loading">
    <div class="ip-list">
      <div class="ip-head">
        <span>客户端 IP</span><span>请求</span><span>拦截</span><span>出站</span><span>Host</span><span>最近</span><span />
      </div>
      <div v-for="row in rows" :key="row.ip" class="ip-row">
        <span class="ip mono">{{ row.ip }}</span>
        <span class="metric">
          <span class="k">请求</span><b class="num">{{ row.requests }}</b>
        </span>
        <span class="metric">
          <span class="k">拦截</span><b class="num" :class="{ danger: row.blocked > 0 }">{{ row.blocked }}</b>
        </span>
        <span class="metric">
          <span class="k">出站</span><b class="num">{{ formatBytes(row.bytesOut) }}</b>
        </span>
        <span class="metric">
          <span class="k">Host</span><b class="num">{{ row.hosts }}</b>
        </span>
        <span class="metric">
          <span class="k">最近</span><b class="mono muted">{{ formatTime(row.lastSeen).slice(5, 16) }}</b>
        </span>
        <span class="ip-ops">
          <n-button size="small" quaternary @click="emit('view', row.ip)">
            <template #icon><Eye :size="14" /></template>
            流量
          </n-button>
          <n-button v-if="ui.canWrite" size="small" quaternary type="error" title="只读账号不能修改" @click="emit('ban', row.ip)">
            <template #icon><Ban :size="14" /></template>
            封禁
          </n-button>
        </span>
      </div>
      <EmptyState v-if="!rows.length && !loading" title="这个时间范围内没有客户端" />
    </div>
  </n-spin>
</template>

<style scoped>
.ip-list { display: flex; flex-direction: column; gap: var(--sp-1); }
.ip-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 70px 70px 90px 60px 90px 130px;
  gap: var(--sp-2);
  padding: 0 var(--sp-3);
  font-size: var(--fs-xs);
  color: var(--muted);
}
.ip-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 70px 70px 90px 60px 90px 130px;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
  font-size: var(--fs-md);
}
.ip-row:hover { border-color: var(--line); background: var(--hover); }
.ip { color: var(--ink); font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.danger { color: var(--bad); font-weight: 600; }
.metric { display: inline-flex; align-items: baseline; gap: var(--sp-1); }
.metric .k { display: none; font-size: var(--fs-2xs); color: var(--muted); }
.ip-ops { display: flex; gap: var(--sp-1); justify-content: flex-end; flex: none; }
.ip-ops :deep(.n-button) { flex: none; }

@media (max-width: 900px) {
  .ip-head { display: none; }
  .ip-row {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--sp-2) var(--sp-3);
    padding: var(--sp-3);
    background: var(--field);
  }
  .ip { grid-column: 1 / -1; font-size: var(--fs-lg); }
  .metric { justify-content: flex-start; }
  .metric .k { display: inline; }
  .ip-ops {
    grid-column: 1 / -1;
    justify-content: flex-start;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
    padding-top: var(--sp-2);
    border-top: 1px solid var(--line-soft);
  }
  .ip-ops :deep(.n-button) { flex: 1 1 auto; }
}
</style>
