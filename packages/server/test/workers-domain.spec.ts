import { describe, expect, it } from 'vitest';

/**
 * v0.9.5 任务四：CF Workers 自定义域名识别（AAAA + 100::/100::1 + proxied）。
 *
 * 实现：packages/web/src/utils/dns-display.ts 的 isCfWorkersRecord。
 * 该函数为纯函数、零依赖，此处逐字复制（与 dock-state.spec 的复制式策略一致），
 * 修改时请两处保持同步。
 */

const WORKERS_PLACEHOLDERS = new Set(['100::', '100::1']);

export interface WorkersRecordLike {
  type: string;
  content: string;
  proxied?: boolean;
}

function isCfWorkersRecord(record: WorkersRecordLike | null | undefined): boolean {
  if (!record) return false;
  if (String(record.type ?? '').trim().toUpperCase() !== 'AAAA') return false;
  if (record.proxied !== true) return false;
  return WORKERS_PLACEHOLDERS.has(String(record.content ?? '').trim().toLowerCase());
}

describe('isCfWorkersRecord（CF Workers 自定义域名识别）', () => {
  it('AAAA + 100:: + proxied → 命中', () => {
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::', proxied: true })).toBe(true);
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::1', proxied: true })).toBe(true);
  });

  it('大小写与首尾空白不影响判断', () => {
    expect(isCfWorkersRecord({ type: 'aaaa', content: ' 100:: ', proxied: true })).toBe(true);
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::1', proxied: true })).toBe(true);
  });

  it('非 proxied 的占位值不命中（手动黑洞路由不受影响）', () => {
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::', proxied: false })).toBe(false);
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::1', proxied: undefined })).toBe(false);
  });

  it('其它类型 / 其它占位值不命中', () => {
    expect(isCfWorkersRecord({ type: 'A', content: '100::', proxied: true })).toBe(false);
    expect(isCfWorkersRecord({ type: 'CNAME', content: '100::', proxied: true })).toBe(false);
    expect(isCfWorkersRecord({ type: 'AAAA', content: '100::2', proxied: true })).toBe(false);
    expect(isCfWorkersRecord({ type: 'AAAA', content: '2606:4700::1111', proxied: true })).toBe(false);
  });

  it('空 / 非法输入返回 false', () => {
    expect(isCfWorkersRecord(null)).toBe(false);
    expect(isCfWorkersRecord(undefined)).toBe(false);
    expect(isCfWorkersRecord({ type: '', content: '', proxied: true })).toBe(false);
  });
});
