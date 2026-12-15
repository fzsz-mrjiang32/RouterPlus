import '../src/env';
import { PrismaClient } from '@prisma/client';
import { buildPresetRules, reseed } from '../src/seed/bootstrap';
import { existsSync, readFileSync } from 'node:fs';
import { tryResolveRepoPath } from '../src/common/paths';

const prisma = new PrismaClient();

/**
 * 手动 seed：`pnpm --filter server prisma:seed`
 * 会把预置规则重置回默认值（同名覆盖），日常启动用不到它——
 * 服务启动时会自动 ensureSeed，库为空才写入。
 */
async function main(): Promise<void> {
  const count = await reseed(prisma);
  process.stdout.write(`[seed] 预置规则已写入 ${count} 条（${buildPresetRules().map((r) => r.name).join('、')}）\n`);

  const draftFile = tryResolveRepoPath('seed/rules.json');
  if (draftFile && existsSync(draftFile)) {
    const drafts = JSON.parse(readFileSync(draftFile, 'utf8')) as Array<Record<string, unknown>>;
    for (const draft of drafts) {
      const name = String(draft.name ?? '');
      if (!name) continue;
      const existing = await prisma.rule.findFirst({ where: { name } });
      if (!existing) {
        await prisma.rule.create({
          data: {
            name,
            enabled: Boolean(draft.enabled ?? false),
            priority: Number(draft.priority ?? 500),
            matchMethod: String(draft.matchMethod ?? '*'),
            matchPath: String(draft.matchPath ?? ''),
            action: String(draft.action ?? 'rewrite'),
            rewritePatch: draft.rewritePatch ? JSON.stringify(draft.rewritePatch) : null,
            note: String(draft.note ?? ''),
          },
        });
      }
    }
    process.stdout.write(`[seed] 合并 ${drafts.length} 条抓包草稿\n`);
  }
}

main()
  .catch((e) => {
    process.stderr.write(String(e) + '\n');
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
