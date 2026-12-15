<script setup lang="ts">
/**
 * 规则命中轨迹列表。
 *
 * 解决的问题：以前流量页只显示「已匹配」，但那个值来自「地址匹配到的第一条规则」，
 * 与「实际执行了哪条」无关。一条 matchPath='*' 的 WAF 规则只要优先级靠前，
 * 就恒显示「已匹配」——哪怕它一条条件都没满足。
 *
 * 现在逐条列出：规则名 + 动作 + 优先级 + 执行状态（已执行 / 匹配未执行 / 被短路），
 * 未执行时附原因，用户能直接看出「为什么这条没生效」。
 */
import { computed } from 'vue';
import { t } from '../i18n';
import { parseRuleTrace, traceTone, type RuleTraceEntry } from '../utils/rule-trace';

const props = withDefaults(
  defineProps<{
    /** 后端返回的 JSON 字符串 */
    raw?: string | null;
    /** 老记录没有轨迹时的兜底：只显示这一条 */
    fallbackName?: string | null;
    fallbackId?: string | null;
    /** 紧凑模式：详情抽屉的概览行用，只显示一行摘要 */
    compact?: boolean;
  }>(),
  { raw: null, fallbackName: null, fallbackId: null, compact: false },
);

const entries = computed<RuleTraceEntry[]>(() => parseRuleTrace(props.raw));

/** 老数据：没有 matchedRules 字段，但 matchedRuleId 有值 */
const legacy = computed(() => entries.value.length === 0 && !!props.fallbackId);

const appliedCount = computed(() => entries.value.filter((e) => e.status === 'applied').length);

const summary = computed(() => {
  if (legacy.value) return props.fallbackName || props.fallbackId || '';
  if (entries.value.length === 0) return t('trace.none');
  return t('trace.summary')
    .replace('{total}', String(entries.value.length))
    .replace('{applied}', String(appliedCount.value));
});

function statusLabel(status: RuleTraceEntry['status']): string {
  return t(`trace.status.${status}`);
}

function actionLabel(action: string): string {
  return t(`trace.action.${action}`);
}
</script>

<template>
  <!-- 老记录：后端还没写 matchedRules，只能如实显示「已匹配」 -->
  <div v-if="legacy" class="trace">
    <span class="pill pill--warn">{{ fallbackName || fallbackId }}</span>
    <span class="trace-legacy">{{ t('trace.legacy') }}</span>
  </div>

  <div v-else-if="entries.length === 0" class="trace-empty">{{ t('trace.none') }}</div>

  <div v-else class="trace">
    <div class="trace-head" :class="{ 'trace-head--compact': compact }">
      <span class="trace-sum">{{ summary }}</span>
    </div>

    <ul v-if="!compact" class="trace-list">
      <li v-for="e in entries" :key="e.id" class="trace-item" :class="`trace-item--${traceTone(e.status)}`">
        <span class="trace-dot" :class="`trace-dot--${traceTone(e.status)}`" />
        <span class="trace-name" :title="e.name">{{ e.name }}</span>
        <span class="trace-action mono">{{ actionLabel(e.action) }}</span>
        <span class="trace-status" :class="`trace-status--${traceTone(e.status)}`">{{ statusLabel(e.status) }}</span>
        <span v-if="e.reason" class="trace-reason">{{ e.reason }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.trace {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-width: 0;
}
.trace-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.trace-sum {
  font-size: var(--text-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.trace-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}
.trace-item {
  display: flex;
  align-items: baseline;
  gap: var(--sp-2);
  padding: var(--sp-1) var(--sp-2);
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  border: 1px solid transparent;
  font-size: var(--text-sm);
  min-width: 0;
  flex-wrap: wrap;
}
/* 已执行：整行略微强调，一眼能看出「这条真的动了」 */
.trace-item--ok {
  border-color: color-mix(in srgb, var(--ok) 30%, transparent);
  background: color-mix(in srgb, var(--ok) 7%, var(--field));
}
.trace-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--muted);
  transform: translateY(-1px);
}
.trace-dot--ok {
  background: var(--ok);
}
.trace-dot--warn {
  background: var(--warn);
}
.trace-dot--idle {
  background: var(--muted);
}
.trace-name {
  font-weight: 600;
  color: var(--ink);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}
.trace-action {
  font-size: var(--text-2xs);
  color: var(--muted);
  padding: 1px var(--sp-1);
  border-radius: 5px;
  background: color-mix(in srgb, var(--muted) 12%, transparent);
  flex: 0 0 auto;
}
.trace-status {
  font-size: var(--text-2xs);
  font-weight: 650;
  flex: 0 0 auto;
}
.trace-status--ok {
  color: var(--ok);
}
.trace-status--warn {
  color: var(--warn);
}
.trace-status--idle {
  color: var(--muted);
}
.trace-reason {
  font-size: var(--text-xs);
  color: var(--muted);
  flex: 1 1 100%;
  padding-left: var(--sp-4);
}
.trace-empty {
  font-size: var(--text-xs);
  color: var(--muted);
}
.trace-legacy {
  font-size: var(--text-xs);
  color: var(--muted);
}
</style>
