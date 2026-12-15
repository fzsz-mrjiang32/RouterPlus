import { describe, expect, it } from 'vitest';
import { scaleValue } from '../../web/src/utils/scale';

describe('scaleValue', () => {
  it('linear 线性归一化', () => {
    expect(scaleValue(0, 0, 100, 'linear')).toBe(0);
    expect(scaleValue(50, 0, 100, 'linear')).toBe(0.5);
    expect(scaleValue(100, 0, 100, 'linear')).toBe(1);
  });

  it('log 放大小值、压缩大值', () => {
    const a = scaleValue(10, 0, 1000, 'log');
    const b = scaleValue(100, 0, 1000, 'log');
    const c = scaleValue(1000, 0, 1000, 'log');
    expect(a).toBeGreaterThan(0);
    expect(a / b).toBeGreaterThan(10 / 100);
    expect(c).toBe(1);
    expect(b).toBeGreaterThan(a);
  });

  it('负数与 v=0 安全', () => {
    expect(scaleValue(-5, 0, 100, 'log')).toBe(0);
    expect(scaleValue(0, 0, 100, 'log')).toBe(0);
    expect(scaleValue(Number.NaN, 0, 100, 'linear')).toBe(0);
  });

  it('max <= min 返回 0', () => {
    expect(scaleValue(5, 10, 10, 'linear')).toBe(0);
    expect(scaleValue(5, 20, 10, 'log')).toBe(0);
  });

  it('结果始终在 0..1', () => {
    expect(scaleValue(1e9, 0, 100)).toBe(1);
    expect(scaleValue(-1e9, 0, 100)).toBe(0);
  });
});

import { scaleSegmentWidths } from '../../web/src/utils/scale';

/**
 * F10.23 waterfall 对数刻度修复：条长 ∝ log10(t+1) 归一化（对自身耗时取对数，
 * 与时间轴位置无关）；linear 分支 dur_i/Σdur_j 与现状语义一致。
 */
describe('scaleSegmentWidths（F10.23）', () => {
  it('log 模式：条长 ∝ log10(dur+1) 归一化，总和为 1', () => {
    const widths = scaleSegmentWidths([73, 47, 61, 52, 1], 'log');
    const sum = widths.reduce((s, w) => s + w, 0);
    expect(sum).toBeCloseTo(1, 6);
    const expected = [73, 47, 61, 52, 1].map((d) => Math.log10(d + 1));
    const expectedSum = expected.reduce((s, v) => s + v, 0);
    widths.forEach((w, i) => expect(w).toBeCloseTo(expected[i] / expectedSum, 6));
  });

  it('视觉验收样例：DNS 条不占满整行且与 TCP 差异可辨', () => {
    const [dns, tcp] = scaleSegmentWidths([73, 47, 61, 52, 1], 'log');
    expect(dns).toBeLessThan(0.9); // 旧行为（端点 log 映射）首段会被放大到接近整行
    expect(dns).toBeGreaterThan(tcp); // log10(74) > log10(48)
    expect(dns / tcp).toBeLessThan(2); // 对数模式差距收敛，但可辨
  });

  it('短阶段相对线性放大、长阶段压缩', () => {
    const logW = scaleSegmentWidths([5, 3000], 'log');
    const linW = scaleSegmentWidths([5, 3000], 'linear');
    expect(logW[0]).toBeGreaterThan(linW[0]); // 5ms 短阶段在对数模式下占比更高
    expect(logW[1]).toBeLessThan(linW[1]);
  });

  it('线性模式：dur_i/Σdur_j，回归锁定', () => {
    const widths = scaleSegmentWidths([73, 47, 61, 52, 1], 'linear');
    const total = 73 + 47 + 61 + 52 + 1;
    widths.forEach((w, i) => expect(w).toBeCloseTo([73, 47, 61, 52, 1][i] / total, 6));
  });

  it('边界：全零回退等宽、负数/非有限按 0、空数组、永不抛错', () => {
    const zeros = scaleSegmentWidths([0, 0, 0, 0, 0], 'log');
    expect(zeros).toHaveLength(5);
    expect(zeros.every((w) => Math.abs(w - 0.2) < 1e-9)).toBe(true);
    const mixed = scaleSegmentWidths([-1, Number.NaN, Number.POSITIVE_INFINITY, 100], 'log');
    expect(mixed.reduce((s, w) => s + w, 0)).toBeCloseTo(1, 6);
    expect(scaleSegmentWidths([], 'log')).toEqual([]);
    expect(scaleSegmentWidths([0], 'linear')).toEqual([1]);
    expect(() => scaleSegmentWidths([1, -2, 3], 'log')).not.toThrow();
  });
});
