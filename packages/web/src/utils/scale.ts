/**
 * 数值 → 展示比例（0..1）。
 *
 * linear：按 max 线性归一化；
 * log：使用 Math.log1p(max(0, x))，小值区间被拉伸、大值被压缩，
 *      适合展示 waterfall 中几十毫秒到几秒的耗时差异。
 *
 * v < 0 一律按 0 处理；max <= 0 返回 0；永不抛错。
 */
export function scaleValue(v: number, min: number, max: number, mode: 'linear' | 'log' = 'linear'): number {
  const safeV = Number.isFinite(v) ? v : 0;
  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) ? max : 0;
  if (safeMax <= safeMin) return 0;
  const x = Math.max(0, safeV - safeMin);
  const span = safeMax - safeMin;
  if (mode === 'log') {
    const denom = Math.log1p(span);
    if (!Number.isFinite(denom) || denom <= 0) return 0;
    const ratio = Math.log1p(x) / denom;
    return Math.min(1, Math.max(0, ratio));
  }
  const ratio = x / span;
  return Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
}

/**
 * 段级归一化（F10.23 waterfall 对数刻度修复，唯一入口 G.15）：
 * - log：width_i = log10(dur_i + 1) / Σ log10(dur_j + 1) —— 对**自身耗时**取对数，
 *   与段在时间轴上的位置无关（禁止对 startMs/endMs 分别过 log 再取差值，那是失真根因）；
 *   全部 dur=0 时回退等宽。
 * - linear：width_i = dur_i / Σ dur_j，与既有语义一致（回归锁定）。
 *
 * 边界：dur<0 / 非有限值按 0；分母 ≤0 回退等宽；空数组返回 []；永不抛错。
 */
export function scaleSegmentWidths(durationsMs: readonly number[], mode: 'linear' | 'log'): number[] {
  const safe = durationsMs.map((d) => (Number.isFinite(d) && d > 0 ? d : 0));
  if (safe.length === 0) return [];
  const weights = safe.map((d) => (mode === 'log' ? Math.log10(d + 1) : d));
  const total = weights.reduce((s, w) => s + (Number.isFinite(w) ? w : 0), 0);
  if (!Number.isFinite(total) || total <= 0) {
    // 全零（或退化）：等宽兜底
    return safe.map(() => 1 / safe.length);
  }
  return weights.map((w) => {
    const ratio = (Number.isFinite(w) ? w : 0) / total;
    return Math.min(1, Math.max(0, ratio));
  });
}
