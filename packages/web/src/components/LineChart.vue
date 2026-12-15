<script setup lang="ts">
import { computed } from 'vue';
import type { StatsBucket } from '../types';
import { t } from '../i18n';
import { scaleValue } from '../utils/scale';

/**
 * 纯 SVG 折线图（不引图表库）：
 * - 实线 = 总请求量，面积渐变填充
 * - 虚线 = 命中规则数
 */
const props = withDefaults(
  defineProps<{ series: StatsBucket[]; height?: number; scale?: 'linear' | 'log' }>(),
  { height: 240, scale: 'log' },
);

const W = 900;
const PAD = { l: 38, r: 14, t: 16, b: 26 };

const innerW = computed(() => W - PAD.l - PAD.r);
const innerH = computed(() => props.height - PAD.t - PAD.b);

const maxY = computed(() => {
  const peak = Math.max(1, ...props.series.map((p) => Math.max(p.total, p.matched)));
  return Math.ceil(peak * 1.15);
});

function xAt(i: number): number {
  const n = Math.max(1, props.series.length - 1);
  return PAD.l + (i / n) * innerW.value;
}

function yAt(v: number): number {
  const ratio = scaleValue(v, 0, maxY.value, props.scale);
  return PAD.t + innerH.value - ratio * innerH.value;
}

function linePath(key: 'total' | 'matched'): string {
  if (props.series.length === 0) return '';
  return props.series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(p[key]).toFixed(1)}`)
    .join(' ');
}

const areaPath = computed(() => {
  if (props.series.length === 0) return '';
  const baseY = (PAD.t + innerH.value).toFixed(1);
  return `${linePath('total')} L${xAt(props.series.length - 1).toFixed(1)},${baseY} L${PAD.l},${baseY} Z`;
});

const yTicks = computed(() => {
  const out: number[] = [];
  for (let i = 0; i <= 4; i += 1) out.push(Math.round((maxY.value / 4) * i));
  return Array.from(new Set(out));
});

const xLabels = computed(() => {
  const step = Math.max(1, Math.round(props.series.length / 6));
  return props.series
    .map((p, i) => ({ i, text: `${new Date(p.hour).getHours()}:00` }))
    .filter((_, i) => i % step === 0);
});

const hasData = computed(() => props.series.some((p) => p.total > 0));
</script>

<template>
  <div class="chart-wrap">
    <svg
      :viewBox="`0 0 ${W} ${height}`"
      width="100%"
      :height="height"
      role="img"
      :aria-label="t('dashboard.volume')"
    >
      <defs>
        <linearGradient id="cc-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2f5cf6" stop-opacity="0.22" />
          <stop offset="100%" stop-color="#2f5cf6" stop-opacity="0" />
        </linearGradient>
      </defs>

      <g>
        <line
          v-for="tk in yTicks"
          :key="`g${tk}`"
          :x1="PAD.l"
          :x2="W - PAD.r"
          :y1="yAt(tk)"
          :y2="yAt(tk)"
          stroke="#eef0f4"
          stroke-width="1"
        />
        <text
          v-for="tk in yTicks"
          :key="`t${tk}`"
          :x="PAD.l - 8"
          :y="yAt(tk) + 3.5"
          fill="#7b8698"
          font-size="10"
          font-family="ui-monospace, Menlo, monospace"
          text-anchor="end"
        >
          {{ tk }}
        </text>
      </g>

      <template v-if="hasData">
        <path :d="areaPath" fill="url(#cc-area)" />
        <path :d="linePath('total')" fill="none" stroke="#2f5cf6" stroke-width="2" stroke-linejoin="round" />
        <path
          :d="linePath('matched')"
          fill="none"
          stroke="#0f9d6b"
          stroke-width="1.5"
          stroke-dasharray="4 4"
          stroke-linejoin="round"
        />
      </template>

      <text
        v-for="l in xLabels"
        :key="`x${l.i}`"
        :x="xAt(l.i)"
        :y="height - 8"
        fill="#7b8698"
        font-size="10"
        font-family="ui-monospace, Menlo, monospace"
        text-anchor="middle"
      >
        {{ l.text }}
      </text>
    </svg>

    <div v-if="!hasData" class="chart-empty">{{ t('dashboard.noData') }}</div>
  </div>
</template>

<style scoped>
.chart-wrap {
  position: relative;
  width: 100%;
}
.chart-empty {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: var(--text-sm);
  color: var(--muted);
  pointer-events: none;
}
</style>
