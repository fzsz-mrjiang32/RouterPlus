<script setup lang="ts">
/**
 * 爬虫七维特征蜘蛛图（纯 SVG 数据可视化，不是图标）。
 *
 * 7 层同心多边形网格 + 7 条轴线 + 顶点短标签 + 数据多边形 + 命中顶点高亮。
 * 颜色全部走现有深浅色 CSS token；viewBox 自适应，360px 屏可完整显示。
 * 装饰性图标（如有）一律走 LucideIcon，本图没有手绘 path 图标。
 */
import { computed } from 'vue';
import { t } from '../../i18n';
import type { CrawlerRadarPoint } from '../../utils/crawler-radar';

const props = defineProps<{ points: CrawlerRadarPoint[] }>();

const CX = 160;
const CY = 128;
const RADIUS = 82;
const LABEL_RADIUS = 110;
const RINGS = 7;

/** 正上方为第 0 轴（响应码），顺时针均分 7 维 */
function polar(index: number, ratio: number): { x: number; y: number } {
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / 7;
  return {
    x: CX + Math.cos(angle) * RADIUS * ratio,
    y: CY + Math.sin(angle) * RADIUS * ratio,
  };
}

function polygon(ratios: number[]): string {
  return ratios
    .map((ratio, i) => {
      const p = polar(i, ratio);
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    })
    .join(' ');
}

const ringPolygons = computed(() =>
  Array.from({ length: RINGS }, (_, idx) => polygon(Array.from({ length: 7 }, () => (idx + 1) / RINGS))),
);

const axes = computed(() =>
  props.points.map((_, i) => {
    const end = polar(i, 1);
    return { x1: CX, y1: CY, x2: end.x, y2: end.y };
  }),
);

const dataPolygon = computed(() => polygon(props.points.map((p) => p.ratio)));

const vertices = computed(() =>
  props.points.map((point, i) => {
    const data = polar(i, Math.max(0.04, point.ratio));
    const label = polar(i, LABEL_RADIUS / RADIUS);
    return {
      key: point.key,
      hit: point.hit,
      x: data.x,
      y: data.y,
      labelX: label.x,
      labelY: label.y,
      textAnchor: label.x < CX - 6 ? 'end' : label.x > CX + 6 ? 'start' : 'middle',
      label: t(point.shortKey),
    };
  }),
);
</script>

<template>
  <figure class="radar">
    <figcaption>{{ t('crawler.radarTitle') }}</figcaption>
    <svg class="radar-svg" viewBox="0 0 320 260" role="img" :aria-label="t('crawler.radarTitle')">
      <title>{{ t('crawler.radarTitle') }}</title>
      <!-- 7 层同心七边形网格 -->
      <polygon
        v-for="(ring, i) in ringPolygons"
        :key="`ring-${i}`"
        class="radar-ring"
        :points="ring"
      />
      <!-- 7 条轴线 -->
      <line
        v-for="(axis, i) in axes"
        :key="`axis-${i}`"
        class="radar-axis"
        :x1="axis.x1"
        :y1="axis.y1"
        :x2="axis.x2"
        :y2="axis.y2"
      />
      <!-- 数据多边形：半透明填充 + 描边 -->
      <polygon class="radar-data" :points="dataPolygon" />
      <!-- 命中顶点高亮 -->
      <circle
        v-for="v in vertices"
        :key="`v-${v.key}`"
        class="radar-vertex"
        :class="{ 'radar-vertex--hit': v.hit }"
        :cx="v.x"
        :cy="v.y"
        r="3.4"
      />
      <!-- 顶点维度名（短标签，i18n 成对） -->
      <text
        v-for="v in vertices"
        :key="`label-${v.key}`"
        class="radar-label"
        :x="v.labelX"
        :y="v.labelY"
        :text-anchor="v.textAnchor"
        dominant-baseline="middle"
      >{{ v.label }}</text>
    </svg>
  </figure>
</template>

<style scoped>
.radar {
  margin: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
figcaption {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--ink-2);
}
.radar-svg {
  width: 100%;
  max-width: 320px;
  height: auto;
  overflow: visible;
}
.radar-ring {
  fill: none;
  stroke: var(--line-soft);
  stroke-width: 1;
}
.radar-axis {
  stroke: var(--line-soft);
  stroke-width: 1;
}
.radar-data {
  fill: var(--accent);
  fill-opacity: 0.18;
  stroke: var(--accent);
  stroke-width: 2;
  stroke-linejoin: round;
}
.radar-vertex {
  fill: var(--surface);
  stroke: var(--accent);
  stroke-width: 1.6;
}
.radar-vertex--hit {
  fill: var(--bad);
  stroke: var(--bad);
}
.radar-label {
  font-size: 10.5px;
  font-weight: 600;
  fill: var(--ink-2);
}
@media (max-width: 400px) {
  .radar-label {
    font-size: 9.5px;
  }
}
</style>
