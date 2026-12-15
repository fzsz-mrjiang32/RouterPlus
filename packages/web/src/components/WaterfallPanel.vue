<script setup lang="ts">
/**
 * F10.16 分侧延时 waterfall + F10.23 对数刻度修复。
 *
 * - 源站侧（side='origin'，需 row.upstreamUrl）：DNS / TCP / TLS 握手合计 /
 *   等待响应 / 下载，来自 upstream-client socket 打点。
 * - 客户端侧（side='client'）：入站 TLS 握手（timingInboundTlsMs，代理视角可观测时
 *   才有值，明文 HTTP 为 null 显示「—」）/ 规则匹配 / 请求体读取·改写 / 等待源站。
 *   两侧数据相互独立，不再共用同一份时间轴。
 * - TLS 只能观测「握手合计」（代理侧无法细分 ClientHello/ServerHello/密钥交换），
 *   界面注明口径，不伪造细分（A.12 Q9 拍板）。
 * - 条长统一走 scaleSegmentWidths()（log ∝ log10(t+1) 归一化；linear dur/Σ，
 *   与旧实现逐像素一致），条按时间顺序依次排布，left 累加。
 */
import { computed, ref } from 'vue';
import { t } from '../i18n';
import { scaleSegmentWidths } from '../utils/scale';
import { sizeText } from '../utils/traffic-display';
import type { TrafficRow } from '../types';

const props = defineProps<{
  row: TrafficRow;
  /** 渲染哪一侧 */
  side: 'client' | 'origin';
}>();

const scale = ref<'linear' | 'log'>('linear');

interface Segment {
  key: string;
  label: string;
  ms: number;
  color: string;
  /** 客户端侧入站 TLS 不可观测时为 true（显示「—」且不计入条） */
  missing?: boolean;
}

const segments = computed<Segment[]>(() => {
  const row = props.row;
  const out: Segment[] = [];
  if (props.side === 'origin') {
    if ((row.timingDnsMs ?? 0) > 0) out.push({ key: 'dns', label: t('detail.dns'), ms: row.timingDnsMs ?? 0, color: 'var(--accent)' });
    if ((row.timingTcpMs ?? 0) > 0) out.push({ key: 'tcp', label: t('detail.tcp'), ms: row.timingTcpMs ?? 0, color: 'var(--ok)' });
    // TLS 握手合计：代理侧只能观测 secureConnect 单点，细分不可伪造
    if ((row.timingTlsMs ?? 0) > 0) out.push({ key: 'tls', label: t('detail.tlsTotal'), ms: row.timingTlsMs ?? 0, color: 'var(--warn)' });
    const ttfb = row.timingTtfbMs ?? 0;
    if (ttfb > 0 || out.length === 0) out.push({ key: 'ttfb', label: t('detail.ttfb'), ms: ttfb, color: 'var(--bad)' });
    const download = row.timingDownloadMs ?? 0;
    if (download > 0 || row.upstreamUrl) out.push({ key: 'download', label: t('detail.downloadPhase'), ms: download, color: 'var(--ink-2)' });
    return out;
  }
  // 客户端侧：入站 TLS（可观测才有）→ 规则匹配 → 请求体读取/改写 → 等待源站
  const inboundTls = row.timingInboundTlsMs;
  out.push({
    key: 'inboundTls',
    label: t('detail.inboundTls'),
    ms: inboundTls == null ? 0 : inboundTls,
    color: 'var(--warn)',
    missing: inboundTls == null,
  });
  out.push({ key: 'rule', label: t('detail.rulePhase'), ms: row.timingRuleMs ?? 0, color: 'var(--accent)' });
  out.push({ key: 'body', label: t('detail.bodyPhase'), ms: row.timingBodyMs ?? 0, color: 'var(--ok)' });
  out.push({ key: 'waitUpstream', label: t('detail.waitUpstream'), ms: row.timingUpstreamMs ?? 0, color: 'var(--bad)' });
  return out;
});

/** 参与条长计算的耗时（missing 段不计入，避免 0 值稀释 log 归一化） */
const durations = computed<number[]>(() =>
  segments.value.filter((s) => !s.missing).map((s) => Math.max(0, s.ms)),
);

/** 归一化条宽（顺序与 segments 中非 missing 段一致） */
const widths = computed<number[]>(() => scaleSegmentWidths(durations.value, scale.value));

/** 渲染模型：segments ⊗ widths，missing 段宽 0 */
const rows = computed<Array<Segment & { width: number; left: number }>>(() => {
  let left = 0;
  let wIdx = 0;
  return segments.value.map((s) => {
    const width = s.missing ? 0 : widths.value[wIdx++] ?? 0;
    const item = { ...s, width, left };
    left += width;
    return item;
  });
});

const totalMs = computed(() => Math.max(1, props.row.durationMs ?? 0, durations.value.reduce((a, b) => a + b, 0)));

function barStyle(item: { width: number; left: number; color: string }): Record<string, string> {
  return {
    left: `${item.left * 100}%`,
    width: `${Math.max(item.width * 100, item.width > 0 ? 1.2 : 0)}%`,
    background: item.color,
  };
}
</script>

<template>
  <section class="wf-panel">
    <div class="wf-head">
      <span class="label">{{ side === 'origin' ? t('detail.timelineOrigin') : t('detail.timelineClient') }}</span>
      <span class="mono muted">{{ t('detail.total') }} {{ row.durationMs }}ms · {{ sizeText(row.respSize) }}</span>
      <!-- v0.11.8：上游复用了 keep-alive 连接时 dns/tcp/tls 三列为 0（不触发握手事件）。
           不标注的话，读者会把「三个 0」误读成「握手 0ms」。 -->
      <span v-if="side === 'origin' && row.connectionReused" class="wf-badge">{{ t('detail.connReused') }}</span>
      <span class="grow"></span>
      <div class="seg">
        <button :class="{ on: scale === 'linear' }" @click="scale = 'linear'">{{ t('detail.linear') }}</button>
        <button :class="{ on: scale === 'log' }" @click="scale = 'log'">{{ t('detail.log') }}</button>
      </div>
    </div>

    <!-- 源站侧：无 upstreamUrl 时整块不渲染（调用方保证），防御性兜底 -->
    <div v-if="side === 'origin' && !row.upstreamUrl" class="wf-empty muted">{{ t('detail.noUpstream') }}</div>
    <div v-else class="wf">
      <div
        v-for="item in rows"
        :key="item.key"
        class="wf-row"
        :title="`${item.label} · ${item.missing ? '—' : `${item.ms}ms`}`"
      >
        <span class="wf-label">{{ item.label }}</span>
        <div class="wf-track">
          <div v-if="!item.missing" class="wf-bar" :style="barStyle(item)"></div>
        </div>
        <span class="wf-ms mono">{{ item.missing ? '—' : item.ms }}</span>
      </div>
    </div>

    <p class="wf-note">
      {{
        side === 'origin'
          ? t('detail.tlsCaliberNote')
          : t('detail.clientCaliberNote')
      }}
    </p>
  </section>
</template>

<style scoped>
.wf-panel {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  padding: var(--sp-3) var(--sp-4);
}
.wf-badge {
  padding: 1px var(--sp-2);
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--field);
  color: var(--ink-2);
  font-size: var(--text-2xs);
  font-weight: 600;
  white-space: nowrap;
}
.wf-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.grow {
  flex: 1;
}
.wf {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.wf-row {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) 56px;
  align-items: center;
  gap: var(--sp-3);
}
.wf-label {
  font-size: var(--text-xs);
  color: var(--muted);
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wf-track {
  position: relative;
  height: 16px;
  border-radius: 5px;
  background: var(--field);
  overflow: hidden;
}
.wf-bar {
  position: absolute;
  top: 0;
  height: 100%;
  border-radius: 5px;
  transition: left 0.2s ease, width 0.2s ease;
}
.wf-ms {
  font-size: var(--text-xs);
  color: var(--ink-2);
  text-align: right;
}
.wf-empty {
  padding: var(--sp-5);
  text-align: center;
  font-size: var(--text-sm);
}
.wf-note {
  margin: 10px 0 0;
  font-size: var(--text-2xs);
  line-height: 1.5;
  color: var(--muted);
}
.seg {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 999px;
  overflow: hidden;
}
.seg button {
  appearance: none;
  border: 0;
  background: var(--surface);
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-2xs);
  padding: 3px var(--sp-2);
  cursor: pointer;
}
.seg button.on {
  background: var(--accent-16);
  color: var(--accent);
}
@media (max-width: 720px) {
  .wf-row {
    grid-template-columns: 78px minmax(0, 1fr) 48px;
  }
}
</style>
