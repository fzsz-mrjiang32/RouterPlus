import { describe, expect, it } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * repair-env.sh：升级把 .env 弄丢之后的抢救工具。
 *
 * 原则是「先找回，再重造」：
 *   1. 原文件还在 → 不碰
 *   2. 快照/备份里有 → 原样找回（ADMIN_PASSWORD / JWT_SECRET / HTTP_PORT 全在）
 *   3. 都没有 → 按目录里实际的 .db 生成，密钥随机、密码打印出来
 */

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'scripts/repair-env.sh');
const LIB = path.join(ROOT, 'scripts/lib');

/** 造一个「装过」的目录：包内脚本 + 一个老库 */
function makeInstall(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rp-repair-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  cpSync(LIB, path.join(dir, 'scripts/lib'), { recursive: true });
  cpSync(SCRIPT, path.join(dir, 'scripts/repair-env.sh'));
  cpSync(path.join(ROOT, '.env.example'), path.join(dir, '.env.example'));
  writeFileSync(path.join(dir, 'package.json'), '{"name":"cloudctl-lab"}\n');
  mkdirSync(path.join(dir, 'packages/server/prisma/data'), { recursive: true });
  writeFileSync(path.join(dir, 'packages/server/prisma/data/cloudctl.db'), 'legacy');
  return dir;
}

/** 隔离 /tmp/rpplus-backup：那是 deploy.sh 的全局备份目录，测试里会互相串 */
function isolatedBackupDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'rp-nobak-'));
  return d;
}

function run(dir: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [path.join(dir, 'scripts/repair-env.sh'), '--dir', dir, ...args], {
    env: { ...process.env, RP_BACKUP_DIR: isolatedBackupDir(), ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ...r, out: `${r.stdout}${r.stderr}` };
}

describe('repair-env.sh', () => {
  it('.env 已存在时不动它', () => {
    const dir = makeInstall();
    const before = 'ADMIN_PASSWORD="keep-me"\nDATABASE_URL="file:./data/x.db"\n';
    writeFileSync(path.join(dir, '.env'), before);
    try {
      const r = run(dir);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('不覆盖');
      expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('从升级快照里找回原文件（密码等配置原样保留）', () => {
    const dir = makeInstall();
    const snap = path.join(dir, '.ota-backup/snapshot-123');
    mkdirSync(snap, { recursive: true });
    writeFileSync(
      path.join(snap, '.env'),
      'ADMIN_PASSWORD="orig-pass"\nJWT_SECRET="0123456789abcdef0123456789abcdef"\nHTTP_PORT="18080"\nDATABASE_URL="file:./data/cloudctl.db"\n',
    );
    try {
      const r = run(dir);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('已从备份找回');
      const env = readFileSync(path.join(dir, '.env'), 'utf8');
      expect(env).toContain('ADMIN_PASSWORD="orig-pass"');
      expect(env).toContain('HTTP_PORT="18080"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('什么都没有时按实际 .db 生成，密钥随机、不留模板占位', () => {
    const dir = makeInstall();
    try {
      const r = run(dir, [], { ADMIN_PASSWORD: 'fixed-pass' });
      expect(r.status, r.out).toBe(0);
      const env = readFileSync(path.join(dir, '.env'), 'utf8');
      // 库名取自目录里真实存在的 cloudctl.db，不是模板里的 rpplus.db
      expect(env).toContain('DATABASE_URL="file:./data/cloudctl.db"');
      expect(env).toContain('ADMIN_PASSWORD="fixed-pass"');
      expect(env).toMatch(/^JWT_SECRET="[0-9a-f]{64}"$/m);
      expect(env).not.toContain('please-generate-a-32-byte-random-secret');
      expect(r.out).toContain('库文件存在');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('单独下载执行（没有 scripts/lib）也能工作', () => {
    const dir = makeInstall();
    const alone = mkdtempSync(path.join(tmpdir(), 'rp-alone-'));
    cpSync(SCRIPT, path.join(alone, 'repair-env.sh'));
    try {
      const r = spawnSync('bash', [path.join(alone, 'repair-env.sh'), '--dir', dir], {
        env: { ...process.env, ADMIN_PASSWORD: 'solo-pass', RP_BACKUP_DIR: isolatedBackupDir() },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
      const env = readFileSync(path.join(dir, '.env'), 'utf8');
      expect(env).toContain('DATABASE_URL="file:./data/cloudctl.db"');
      expect(env).toContain('ADMIN_PASSWORD="solo-pass"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(alone, { recursive: true, force: true });
    }
  });

  it('--force 重写前会留一份备份', () => {
    const dir = makeInstall();
    writeFileSync(path.join(dir, '.env'), 'ADMIN_PASSWORD="old"\n');
    try {
      const r = run(dir, ['--force'], { ADMIN_PASSWORD: 'new-pass' });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('已备份现有 .env');
      expect(existsSync(path.join(dir, '.env'))).toBe(true);
      expect(readFileSync(path.join(dir, '.env'), 'utf8')).toContain('ADMIN_PASSWORD="new-pass"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
