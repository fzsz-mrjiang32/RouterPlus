<script setup lang="ts">
/**
 * 爬虫七维特征蜘蛛图（纯 SVG 数据可视化，不是图标）。
 *
 * 7 层同心多边形网格 + 7 条轴线 + 顶点短标签 + 数据多边形 + 命中顶点高亮。
 * 颜色全部走现有深浅色 CSS token；viewBox 自适应，360px 屏可完整显示。
 * 装饰性图标（如有）一律走 LucideIcon，本图没有手绘 path 图标。
 *
 * v0.11.7：多边形与顶点共用 radarRatios()（带半径下限），
 * 修掉「多个维度低分时多边形塌成一条线、圆点飘在外面」的错乱渲染。
 */
import { computed } from 'vue';
import { t } from '../../i18n';
import { radarRatios, type CrawlerRadarPoint } from '../../utils/crawler-radar';

const props = defineProps<{ points: CrawlerRadarPoint[] }>();

const CX = 160;
const CY = 128;
const RADIUS = 82;
const LABEL_RADIUS = 110;
const RINGS = 7;

const AXIS_COUNT = 7;

/** 正上方为第 0 轴（响应码），顺时针均分 7 维 */
function polar(index: number, ratio: number): { x: number; y: number } {
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / AXIS_COUNT;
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
  Array.from({ length: RINGS }, (_, idx) => polygon(Array.from({ length: AXIS_COUNT }, () => (idx + 1) / RINGS))),
);

/** 多边形与顶点共用的半径比例（未命中维也有下限，不会塌到圆心） */
const ratios = computed(() => radarRatios(props.points));

const axes = computed(() =>
  props.points.map((point, i) => {
    const end = polar(i, 1);
    return { x1: CX, y1: CY, x2: end.x, y2: end.y, hit: point.hit, key: point.key };
  }),
);

const dataPolygon = computed(() => polygon(ratios.value));

const vertices = computed(() =>
  props.points.map((point, i) => {
    const data = polar(i, ratios.value[i] ?? 0);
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

/** 命中维数：低分多维时图形很小，用文字补足可读性 */
const hitCount = computed(() => props.points.filter((p) => p.hit).length);
</script>

<template>
  <figure class="radar">
    <figcaption>
      {{ t('crawler.radarTitle') }}
      <span class="radar-sub mono">{{ t('crawler.radarHitCount', { n: hitCount, total: points.length }) }}</span>
    </figcaption>
    <svg class="radar-svg" viewBox="0 0 320 260" role="img" :aria-label="t('crawler.radarTitle')">
      <title>{{ t('crawler.radarTitle') }}</title>
      <!-- 7 层同心七边形网格 -->
      <polygon
        v-for="(ring, i) in ringPolygons"
        :key="`ring-${i}`"
        class="radar-ring"
        :points="ring"
      />
      <!-- 7 条轴线（命中维高亮） -->
      <line
        v-for="(axis, i) in axes"
        :key="`axis-${i}`"
        class="radar-axis"
        :class="{ 'radar-axis--hit': axis.hit }"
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
        r="2.2"
      />
      <!-- 顶点维度名（短标签，i18n 成对） -->
      <text
        v-for="v in vertices"
        :key="`label-${v.key}`"
        class="radar-label"
        :class="{ 'radar-label--hit': v.hit }"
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
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--ink-2);
}
.radar-sub {
  margin-left: 6px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--muted);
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
.radar-axis--hit {
  stroke: var(--bad);
  stroke-opacity: 0.45;
  stroke-dasharray: 3 3;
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
  stroke-width: 1.3;
}
.radar-vertex--hit {
  fill: var(--bad);
  stroke: var(--bad);
}
.radar-label {
  font-size: var(--text-2xs);
  font-weight: 600;
  fill: var(--ink-2);
}
.radar-label--hit {
  fill: var(--bad);
}
@media (max-width: 400px) {
  .radar-label {
    font-size: var(--text-2xs);
  }
}
</style>
