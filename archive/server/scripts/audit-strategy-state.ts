/**
 * 只读排查脚本：找出可能被旧 normalizeComponentState() 误改的历史策略。
 *
 * 背景（v0.9.8）：v0.9.7 及以前会把 state='2'（恢复后按 componentCode 精确禁用）
 * 归一成 '1'（整包禁用），静默扩大管控范围。这个脚本扫描模板草稿与流量样本，
 * 列出最可疑的记录，不做任何写操作。
 *
 * 用法：
 *   pnpm --filter server audit:strategy
 *   pnpm --filter server audit:strategy -- --json        # 机器可读输出
 *   pnpm --filter server audit:strategy -- --traffic 2000 # 多扫 2000 条流量
 */
import '../src/env';
import { PrismaClient } from '@prisma/client';
import { auditPolicy, policyOf, type AuditFinding } from '../src/strategy/strategy-audit';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const trafficIdx = args.findIndex((x) => x === '--traffic');
const trafficLimit = trafficIdx >= 0 ? Number.parseInt(args[trafficIdx + 1] ?? '500', 10) : 500;

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  const findings: AuditFinding[] = [];
  try {
    const templates = await prisma.strategyTemplate.findMany({ orderBy: { updatedAt: 'desc' } }).catch((e: unknown) => {
      process.stderr.write(
        `[audit] 读取 StrategyTemplate 失败（先执行 pnpm db:migrate？）：${String(e instanceof Error ? e.message : e)}\n`,
      );
      return [];
    });
    for (const t of templates) {
      for (const [label, raw] of [
        ['template.draftJson', t.draftJson],
        ['template.originalJson', t.originalJson],
      ] as const) {
        const policy = policyOf(raw);
        if (policy) findings.push(...auditPolicy(policy, label, `${t.name} (${t.id})`));
      }
    }

    const logs = await prisma.trafficLog
      .findMany({
        where: { path: { contains: 'getUserStrategy' } },
        orderBy: { ts: 'desc' },
        take: Math.max(1, Number.isFinite(trafficLimit) ? trafficLimit : 500),
        select: { id: true, ts: true, respBody: true },
      })
      .catch((e: unknown) => {
        process.stderr.write(
          `[audit] 读取 TrafficLog 失败（先执行 pnpm db:migrate？）：${String(e instanceof Error ? e.message : e)}\n`,
        );
        return [];
      });
    for (const log of logs) {
      const policy = policyOf(log.respBody);
      if (policy) findings.push(...auditPolicy(policy, 'traffic.respBody', `${log.ts.toISOString()} (${log.id})`));
    }
  } finally {
    await prisma.$disconnect();
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ count: findings.length, findings }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`[audit] 可疑/提示记录 ${findings.length} 条（只读，未修改数据库）\n`);
  for (const f of findings) {
    process.stdout.write(
      `[${f.level}] ${f.source} ${f.ref} app=${f.appName} state=${f.rawState} codes=${f.codes}\n  ${f.reason}\n`,
    );
  }
}

main().catch((e) => {
  process.stderr.write(`[audit] 失败：${String(e instanceof Error ? e.stack ?? e.message : e)}\n`);
  process.exitCode = 1;
});
