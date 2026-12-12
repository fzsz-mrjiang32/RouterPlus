/**
 * 仓库动态排序纯函数：发布与提交按时间统一倒序（最新在前）。
 *
 * 抽取到无框架依赖的模块，便于：
 * - composable 拉取后合并排序（发布/提交不再分区展示，而是按时间混排）；
 * - localStorage 缓存兜底读取时也重新排序（兼容旧缓存的分区顺序）；
 * - 单元测试直接覆盖排序语义。
 */

export interface TimedActivity {
  at: string;
}

/**
 * 按 `at` 倒序排列；时间无效/缺失的条目排到最后。
 * 不修改原数组（返回新数组），稳定排序由 ES2019 Array#sort 保证。
 */
export function sortByTimeDesc<T extends TimedActivity>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const ta = Date.parse(a.at);
    const tb = Date.parse(b.at);
    const aValid = !Number.isNaN(ta);
    const bValid = !Number.isNaN(tb);
    if (!aValid && !bValid) return 0;
    if (!aValid) return 1;
    if (!bValid) return -1;
    return tb - ta;
  });
}
