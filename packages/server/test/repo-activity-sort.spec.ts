import { describe, expect, it } from 'vitest';
import { sortByTimeDesc } from '../../web/src/utils/repo-activity';

/**
 * v2.0.0-a3：仓库动态必须按时间统一排序。
 * 旧实现是 [...releases, ...commits] 直接拼接，导致「发布永远在提交上面」，
 * 与每条动态自带的 at 时间无关。修复后发布/提交按 at 倒序混排。
 */
describe('仓库动态按时间排序 sortByTimeDesc', () => {
  it('发布与提交按 at 倒序混排，不再分区堆放', () => {
    const items = [
      { kind: 'release', at: '2026-12-01T10:00:00Z', title: '旧发布' },
      { kind: 'commit', at: '2026-12-12T09:00:00Z', title: '最新提交' },
      { kind: 'release', at: '2026-12-13T08:00:00Z', title: '最新发布' },
      { kind: 'commit', at: '2026-12-05T12:00:00Z', title: '较旧提交' },
    ];
    expect(sortByTimeDesc(items).map((x) => x.title)).toEqual(['最新发布', '最新提交', '较旧提交', '旧发布']);
  });

  it('无有效时间的条目排到最后，且不修改原数组', () => {
    const items = [
      { at: '', title: '无时间' },
      { at: '2026-12-12T09:00:00Z', title: '有效' },
      { at: 'not-a-date', title: '坏时间' },
    ];
    const sorted = sortByTimeDesc(items);
    expect(sorted.map((x) => x.title)).toEqual(['有效', '无时间', '坏时间']);
    expect(items.map((x) => x.title)).toEqual(['无时间', '有效', '坏时间']); // 原数组未被改动
  });

  it('缓存里的旧分区顺序会被重新按时间打散', () => {
    const cached = [
      { kind: 'release', at: '2026-12-01T10:00:00Z', title: '老发布' },
      { kind: 'commit', at: '2026-12-12T09:00:00Z', title: '新提交' },
    ];
    expect(sortByTimeDesc(cached).map((x) => x.kind)).toEqual(['commit', 'release']);
  });
});
