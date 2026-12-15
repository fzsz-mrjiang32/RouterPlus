import { describe, expect, it } from 'vitest';
import { logRing } from '../src/common/log-buffer';

/**
 * 环形缓冲的纯逻辑测试：直接向 logRing.push 喂行，
 * 不经过 process.stdout 劫持（vitest 会在每个用例 teardown 恢复
 * process.stdout.write，劫持的端到端效果在真机启动时通过「日志页」验证）。
 */

describe('log-ring 控制台日志环形缓冲', () => {
  it('按换行落条，且一条一行', () => {
    const before = logRing.query(1, 0).items[0]?.seq ?? 0;
    logRing.push('__ring_a__\n__ring_b__\n');
    const fresh = logRing.since(before);
    const texts = fresh.map((r) => r.text);
    expect(texts).toContain('__ring_a__');
    expect(texts).toContain('__ring_b__');
  });

  it('不含换行的输出暂存，与下一行合并落条', () => {
    const before = logRing.query(1, 0).items[0]?.seq ?? 0;
    logRing.push('__ring_part_');
    expect(logRing.since(before).length).toBe(0);
    logRing.push('1__\n');
    const fresh = logRing.since(before);
    expect(fresh.map((r) => r.text)).toContain('__ring_part_1__');
  });

  it('query 最新在前并支持 offset/limit 分页', () => {
    const before = logRing.query(1, 0).items[0]?.seq ?? 0;
    for (const t of ['__pg_a__', '__pg_b__', '__pg_c__']) logRing.push(`${t}\n`);
    const page1 = logRing.query(2, 0);
    expect(page1.items[0].text).toBe('__pg_c__');
    expect(page1.items[1].text).toBe('__pg_b__');
    const page2 = logRing.query(2, 2);
    expect(page2.items[0].text).toBe('__pg_a__');
    expect(page2.items[0].seq).toBe(page1.items[1].seq - 1);
    void before;
  });

  it('since 增量按时间正序', () => {
    const lastSeq = logRing.query(1, 0).items[0]?.seq ?? 0;
    logRing.push('__inc_b__\n__inc_c__\n');
    const fresh = logRing.since(lastSeq);
    expect(fresh.map((r) => r.text)).toContain('__inc_b__');
    for (let i = 1; i < fresh.length; i += 1) {
      expect(fresh[i].seq).toBeGreaterThan(fresh[i - 1].seq);
    }
  });

  it('级别判定：error / warn / debug / info / 普通输出', () => {
    const before = logRing.query(1, 0).items[0]?.seq ?? 0;
    logRing.push('ECONNREFUSED something\n');
    logRing.push('WARN deprecated api\n');
    logRing.push('[DEBUG] traced\n');
    logRing.push('[INFO] started\n');
    logRing.push('plain output\n');
    const fresh = logRing.since(before);
    const byText = (t: string) => fresh.find((r) => r.text.includes(t))?.level;
    expect(byText('ECONNREFUSED')).toBe('error');
    expect(byText('deprecated')).toBe('warn');
    expect(byText('[DEBUG]')).toBe('debug');
    expect(byText('[INFO]')).toBe('info');
    expect(byText('plain output')).toBe('log');
  });

  it('ANSI 转义序列被剥离', () => {
    const before = logRing.query(1, 0).items[0]?.seq ?? 0;
    logRing.push('\u001b[32m__ansi_ok__\u001b[0m\n');
    const item = logRing.since(before).find((r) => r.text.includes('__ansi_ok__'));
    expect(item?.text).toBe('__ansi_ok__');
  });

  it('超长单行被截断，环形缓冲不会无限增长', () => {
    const big = 'x'.repeat(6000);
    logRing.push(`${big}\n`);
    const item = logRing.query(1, 0).items[0];
    expect(item.text.length).toBeLessThanOrEqual(4001); // 4000 + 截断省略号
  });
});
