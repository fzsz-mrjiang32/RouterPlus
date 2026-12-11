import { describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * DATABASE_URL 解析契约（v1.0.1 事故的回归测试）。
 *
 * 事故现场：老 cloudctl-lab 机器升级，迁移步骤报
 *   Error code: P1012 / Environment variable not found: DATABASE_URL
 * 因为 update.sh 只做 `set -a; . ./.env; set +a`，而那类机器把 DATABASE_URL
 * 写在 systemd 单元里，.env 里没有这一行。
 *
 * 这里覆盖两件事：
 *   1. scripts/lib/env.sh 与 update.sh 里的**内联副本**必须逐字一致
 *      （update.sh 是下载后单独执行的资产，不能 source 目标目录里的 lib）；
 *   2. 解析顺序符合预期：.env → packages/server(.prisma)/.env → systemd 单元 →
 *      目录里实际的 .db → 空（由调用方兜默认值）。
 */

const ROOT = path.resolve(__dirname, '../../..');
const LIB = path.join(ROOT, 'scripts/lib/env.sh');
const UPDATE = path.join(ROOT, 'scripts/ota/update.sh');
const START = path.join(ROOT, 'scripts/start.sh');

/** 造一个最小安装目录，scripts/ 从仓库拷（start.sh 会 source scripts/lib/env.sh） */
function makeDir(env?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rp-dburl-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(ROOT, 'scripts/lib'), path.join(dir, 'scripts/lib'), { recursive: true });
  cpSync(START, path.join(dir, 'scripts/start.sh'));
  mkdirSync(path.join(dir, 'packages/server/prisma/data'), { recursive: true });
  if (env !== undefined) writeFileSync(path.join(dir, '.env'), env);
  return dir;
}

/** 用 update.sh 的 --print-db-url（走内联副本）解析 */
function resolveViaUpdate(dir: string, extraEnv: Record<string, string> = {}): string {
  const r = spawnSync('bash', [UPDATE, '--print-db-url'], {
    env: { ...process.env, ROUTERPLUS_DIR: dir, ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

/** 用 start.sh 的 --print-db-url（走 lib）解析 */
function resolveViaStart(dir: string, extraEnv: Record<string, string> = {}): string {
  const r = spawnSync('bash', [path.join(dir, 'scripts/start.sh'), '--print-db-url'], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe('DATABASE_URL 解析', () => {
  it('lib 与 update.sh 内联副本逐字一致（改一处必须改两处）', () => {
    const lib = readFileSync(LIB, 'utf8');
    const body = lib.slice(lib.indexOf('# rp_env_get <file> <KEY>')).trimEnd();
    const update = readFileSync(UPDATE, 'utf8');
    const inline = update.split('# >>> rp-dburl >>>\n')[1].split('# <<< rp-dburl <<<')[0].trimEnd();
    expect(inline).toBe(body);
  });

  it('.env 里有 DATABASE_URL 时直接用它', () => {
    const dir = makeDir('DATABASE_URL="file:./data/rpplus.db"\n');
    try {
      expect(resolveViaUpdate(dir)).toBe('file:./data/rpplus.db');
      expect(resolveViaStart(dir)).toBe('file:./data/rpplus.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('.env 缺这一行时，用目录里实际的库（老机器叫 cloudctl.db）', () => {
    const dir = makeDir('HTTP_PORT="8080"\nADMIN_PASSWORD="x"\n');
    writeFileSync(path.join(dir, 'packages/server/prisma/data/cloudctl.db'), 'db');
    try {
      expect(resolveViaUpdate(dir)).toBe('file:./data/cloudctl.db');
      expect(resolveViaStart(dir)).toBe('file:./data/cloudctl.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('BOM / CRLF / export 前缀 / 单引号都能解析', () => {
    const dir = makeDir('\ufeffexport DATABASE_URL=\'file:./data/bom.db\'\r\n');
    try {
      expect(resolveViaUpdate(dir)).toBe('file:./data/bom.db');
      expect(resolveViaStart(dir)).toBe('file:./data/bom.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('.env 没有时从 systemd 单元（EnvironmentFile=）里取', () => {
    const dir = makeDir();
    const units = mkdtempSync(path.join(tmpdir(), 'rp-units-'));
    const envFile = path.join(dir, 'service.env');
    writeFileSync(envFile, 'DATABASE_URL="file:/srv/legacy.db"\n');
    writeFileSync(
      path.join(units, 'cloudctl-lab.service'),
      `[Service]\nWorkingDirectory=${dir}\nEnvironmentFile=${envFile}\nExecStart=/bin/true\n`,
    );
    try {
      expect(resolveViaUpdate(dir, { RP_UNIT_DIRS: units })).toBe('file:/srv/legacy.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(units, { recursive: true, force: true });
    }
  });

  it('全都没有时返回空（start.sh 自己兜默认值，不会崩）', () => {
    const dir = makeDir();
    try {
      expect(resolveViaUpdate(dir, { RP_UNIT_DIRS: '/nonexistent' })).toBe('');
      expect(resolveViaStart(dir, { RP_UNIT_DIRS: '/nonexistent' })).toBe('file:./data/rpplus.db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
