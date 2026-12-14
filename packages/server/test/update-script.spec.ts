import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/**
 * update.sh 端到端（本地假 release，真跑一遍升级流程）。
 *
 * 为什么要有这个文件：v1.0.1 发布后，老 cloudctl-lab 机器升级在「应用数据库迁移」
 * 一步挂掉——
 *   Error code: P1012 / Environment variable not found: DATABASE_URL
 * 原因是迁移步骤只做 `set -a; . ./.env; set +a`，而那类机器把 DATABASE_URL 写在
 * systemd 单元里，.env 里根本没有这一行。用 grep 锁不住（脚本里确实"有" DATABASE_URL
 * 这个字样），必须把 update.sh 真跑一遍、断言 prisma 进程拿到的环境。
 *
 * 假 release 的结构：manifest.json + update.sh + project.b64（base64 的 tar.gz），
 * 里面的 prisma 是个只记录参数与环境变量的 shell 脚本，主进程是个只答 /health 的
 * node 脚本——足够覆盖 mv 换目录、DATABASE_URL 解析、迁移、重启验证整条链路。
 */

const ROOT = path.resolve(__dirname, '../../..');
const UPDATE = path.join(ROOT, 'scripts/ota/update.sh');
const START = path.join(ROOT, 'scripts/start.sh');
const ENV_LIB = path.join(ROOT, 'scripts/lib/env.sh');

const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

function freePort(): number {
  for (let i = 0; i < 20; i++) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    // 用 curl 探测 + 记录本进程内已分配端口：全量并行时多文件同跑，随机端口可能撞车，
    // 撞车会让假服务的 /health 连到别的测试进程上（表现为升级卡到 90s 超时、status=null）。
    if (usedPorts.has(port)) continue;
    const r = spawnSync('bash', ['-c', `curl -s -o /dev/null --max-time 1 http://127.0.0.1:${port}/`]);
    if (r.status !== 0) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error('找不到空闲端口');
}
/** 本测试文件已分配过的端口，避免同一进程内重复分配。 */
const usedPorts = new Set<number>();

function startStaticServer(dir: string): { port: number; stop: () => void } {
  const port = freePort();
  const child = spawn(
    'python3',
    ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', dir],
    { stdio: 'ignore' },
  );
  for (let i = 0; i < 50; i++) {
    const r = spawnSync('bash', ['-c', `curl -s -o /dev/null --max-time 1 http://127.0.0.1:${port}/manifest.json`]);
    if (r.status === 0) break;
    spawnSync('bash', ['-c', 'sleep 0.1']);
  }
  return { port, stop: () => child.kill('SIGKILL') };
}

/**
 * 造一个假 release：新版本代码树 + 只记录调用的 prisma。
 * @param opts.version 假版本号（/health 会原样上报，update.sh 拿它做重启校验）
 * @param opts.prismaExit prisma 的退出码（模拟迁移失败）
 */
function makeRelease(opts: {
  version: string;
  prismaExit?: number;
  binLayout?: 'root' | 'server';
  /** 写进包内 .env.example 的端口（.env 丢失时生成新配置会用到） */
  port?: number;
}): string {
  const work = mkdtempSync(path.join(tmpdir(), 'rp-rel-'));
  const tree = path.join(work, 'routerplus');
  mkdirSync(path.join(tree, 'packages/web/dist'), { recursive: true });
  mkdirSync(path.join(tree, 'packages/server/dist'), { recursive: true });
  mkdirSync(path.join(tree, 'packages/server/prisma'), { recursive: true });
  mkdirSync(path.join(tree, 'packages/server/prisma/data'), { recursive: true });
  mkdirSync(path.join(tree, 'scripts/lib'), { recursive: true });
  // pnpm 布局下 prisma 常只装在 server 包里（根 node_modules/.bin 没有它）
  const binDir =
    opts.binLayout === 'server' ? 'packages/server/node_modules/.bin' : 'node_modules/.bin';
  mkdirSync(path.join(tree, binDir), { recursive: true });

  writeFileSync(path.join(tree, 'package.json'), '{"name":"routerplus","private":true}\n');
  writeFileSync(
    path.join(tree, '.env.example'),
    `DATABASE_URL="file:./data/rpplus.db"\nHTTP_PORT="${opts.port ?? 8080}"\nADMIN_PASSWORD="change-me-please"\nJWT_SECRET="please-generate-a-32-byte-random-secret"\n`,
  );
  writeFileSync(path.join(tree, 'packages/web/dist/index.html'), '<!doctype html><title>rp</title>\n');
  writeFileSync(
    path.join(tree, 'packages/server/prisma/schema.prisma'),
    'datasource db {\n  provider = "sqlite"\n  url      = env("DATABASE_URL")\n}\n',
  );
  writeFileSync(path.join(tree, 'scripts/start.sh'), readFileSync(START));
  writeFileSync(path.join(tree, 'scripts/lib/env.sh'), readFileSync(ENV_LIB));

  // 主进程：只答 /health，版本号就是"新版本"
  writeFileSync(
    path.join(tree, 'packages/server/dist/main.js'),
    `const http = require('http');
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '${opts.version}' }));
    return;
  }
  res.writeHead(404); res.end();
}).listen(process.env.HTTP_PORT || 8080);
`,
  );

  // 假 prisma：把参数、DATABASE_URL、以及"迁移这一刻还有几个 dist/main.js 进程存活"
  // 记到文件里，供断言（v2.0.0-a4：迁移前必须先停旧服务释放 SQLite 连接）。
  writeFileSync(
    path.join(tree, binDir, 'prisma'),
    `#!/usr/bin/env bash
_local_main="$(pgrep -f 'dist/main.js' 2>/dev/null | tr '\\n' ',' || true)"
printf 'ARGS=%s\\nDATABASE_URL=%s\\nMAIN_ALIVE_AT_MIGRATE=%s\\n' "$*" "\${DATABASE_URL:-<未设置>}" "\${_local_main:-none}" >> "\${RP_PRISMA_LOG:?}"
exit ${opts.prismaExit ?? 0}
`,
  );
  chmodSync(path.join(tree, binDir, 'prisma'), 0o755);

  const tarball = path.join(work, 'project.tar.gz');
  const r = spawnSync('tar', ['-czf', tarball, '-C', work, 'routerplus']);
  expect(r.status, String(r.stderr)).toBe(0);
  const b64 = readFileSync(tarball).toString('base64');
  writeFileSync(path.join(work, 'project.b64'), b64);
  writeFileSync(path.join(work, 'update.sh'), readFileSync(UPDATE));
  writeFileSync(
    path.join(work, 'manifest.json'),
    JSON.stringify({
      version: opts.version,
      generatedAt: new Date().toISOString(),
      files: {
        'update.sh': sha256(readFileSync(UPDATE)),
        'project.b64': sha256(b64),
      },
    }),
  );
  return work;
}

/** 老机器夹具：.env 里没有 DATABASE_URL（写在 systemd 单元里），库叫 cloudctl.db */
function makeLegacyInstall(port: number): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rp-legacy-'));
  mkdirSync(path.join(dir, 'packages/server/prisma/data'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/server/data'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/server/dist'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"name":"cloudctl-lab"}\n');
  writeFileSync(
    path.join(dir, '.env'),
    `UPSTREAM_BASE="https://s.boeyu.com"\nADMIN_PASSWORD="old-pass"\nJWT_SECRET="oldsecret"\nHTTP_PORT="${port}"\n`,
  );
  writeFileSync(path.join(dir, 'packages/server/prisma/data/cloudctl.db'), 'legacy-db');
  writeFileSync(path.join(dir, 'packages/server/data/keep.txt'), 'upload');
  return dir;
}

function runUpdate(releaseDir: string, installDir: string, prismaLog: string) {
  const manifest = JSON.parse(readFileSync(path.join(releaseDir, 'manifest.json'), 'utf8'));
  const srv = startStaticServer(releaseDir);
  // 输出写文件而不是走管道：update.sh 会把服务 nohup 到后台，子进程继承管道后
  // spawnSync 会一直等 EOF，表现成测试"卡死"（实测 120s 都不返回）。
  const outPath = path.join(releaseDir, 'update.out');
  const fd = openSync(outPath, 'w');
  try {
    const r = spawnSync('bash', [path.join(releaseDir, 'update.sh')], {
      env: {
        ...process.env,
        OTA_SOURCE_URL: `http://127.0.0.1:${srv.port}`,
        OTA_PROJECT_SHA256: manifest.files['project.b64'],
        OTA_EXPECTED_VERSION: manifest.version,
        OTA_MIRROR: 'off',
        OTA_INTERACTIVE: '0',
        ROUTERPLUS_DIR: installDir,
        RP_PRISMA_LOG: prismaLog,
        // v2.0.0-a11：端到端夹具不验证用户加固（由 ota-nonroot.spec.ts 静态断言），
        // 关掉建用户/chown，避免在 CI 机器留下 rpplus 用户或改临时目录属主。
        RP_MANAGE_USER: '0',
      },
      timeout: 90_000,
      stdio: ['ignore', fd, fd],
    });
    closeSync(fd);
    return { ...r, out: readFileSync(outPath, 'utf8') };
  } finally {
    srv.stop();
  }
}

const killApp = () => spawnSync('bash', ['-c', "pkill -f 'dist/main.js' 2>/dev/null || true"]);

/** 起一个命令行里含 dist/main.js 但不占端口的假旧进程（模拟升级前仍在跑的服务）。 */
function spawnFakeOldService(): { pid: number; stop: () => void } {
  const child = spawn('bash', ['-c', 'exec -a "/opt/fake/packages/server/dist/main.js" sleep 300'], {
    stdio: 'ignore',
    detached: false,
  });
  return { pid: child.pid!, stop: () => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } } };
}

describe('update.sh 端到端（假 release）', () => {
  it('.env 里没有 DATABASE_URL 时，从实际 .db 推出来并传给 prisma（v1.0.1 事故）', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9' });
    const install = makeLegacyInstall(port);
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    try {
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).toBe(0);
      // 解析结果进日志，也进 prisma 的环境
      expect(r.out).toContain('DATABASE_URL=file:./data/cloudctl.db');
      const log = readFileSync(prismaLog, 'utf8');
      expect(log).toContain('DATABASE_URL=file:./data/cloudctl.db');
      expect(log).toContain('migrate deploy');
      // 写回 .env：否则下次 systemd 没注入时服务进程还是读不到
      expect(readFileSync(path.join(install, '.env'), 'utf8')).toContain('DATABASE_URL="file:./data/cloudctl.db"');
      // 老库与上传目录原样跟着走
      expect(readFileSync(path.join(install, 'packages/server/prisma/data/cloudctl.db'), 'utf8')).toBe('legacy-db');
      expect(readFileSync(path.join(install, 'packages/server/data/keep.txt'), 'utf8')).toBe('upload');
      // 旧代码目录成功后清理干净（不留 .ota-old-* 垃圾）
      const siblings = readdirSync(path.dirname(install)).filter((n) => n.startsWith(path.basename(install) + '.ota-old-'));
      expect(siblings).toEqual([]);
      // 服务真的起来了，且版本是新版本
      const health = spawnSync('bash', ['-c', `curl -s --max-time 3 http://127.0.0.1:${port}/health`], {
        encoding: 'utf8',
      });
      expect(health.stdout).toContain('9.9.9');
    } finally {
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('迁移失败时回滚到旧版本，不留半升级状态', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9', prismaExit: 1 });
    const install = makeLegacyInstall(port);
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    try {
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toMatch(/迁移失败/);
      // 目录还在原位，数据与 .env 都在（不是"目录被删了"的半成品）
      expect(existsSync(path.join(install, 'packages/server/prisma/data/cloudctl.db'))).toBe(true);
      expect(readFileSync(path.join(install, 'packages/server/data/keep.txt'), 'utf8')).toBe('upload');
      // 新代码没留下（package.json 仍是旧品牌那个）
      expect(readFileSync(path.join(install, 'package.json'), 'utf8')).toContain('cloudctl-lab');
    } finally {
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('迁移前先停旧服务释放 SQLite 连接（修复 database is locked）', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9' });
    const install = makeLegacyInstall(port);
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    const fake = spawnFakeOldService();
    try {
      // 升级前旧服务进程仍在跑（持有 DB 连接的等价信号就是 dist/main.js 进程存活）
      expect(spawnSync('bash', ['-c', "pgrep -f 'dist/main.js' >/dev/null && echo yes || echo no"], { encoding: 'utf8' }).stdout.trim()).toBe('yes');
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/已停止旧服务进程/);
      // 关键断言：prisma 迁移执行那一刻，已经没有 dist/main.js 进程存活 → SQLite 锁已释放
      const log = readFileSync(prismaLog, 'utf8');
      expect(log).toMatch(/MAIN_ALIVE_AT_MIGRATE=none/);
      expect(log).not.toMatch(/MAIN_ALIVE_AT_MIGRATE=[^n]/);
    } finally {
      fake.stop();
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('prisma 只装在 packages/server 里时，--schema 仍能解析（相对部署根目录）', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9', binLayout: 'server' });
    const install = makeLegacyInstall(port);
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    try {
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).toBe(0);
      // 曾经写成 ../../packages/...（误以为相对 bin 目录），只有 server 包内装了 prisma
      // 的机器会报 "Could not load `--schema` from provided path"
      const log = readFileSync(prismaLog, 'utf8');
      expect(log).toContain('--schema packages/server/prisma/schema.prisma');
      expect(log).not.toContain('../../packages/server/prisma/schema.prisma');
    } finally {
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('升级后发现 .env 丢了：从快照/模板恢复，服务照常起来', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9', port });
    const install = makeLegacyInstall(port);
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    // 模拟 v1.0.2 现场：升级后 .env 不见了（连快照都没留下）
    rmSync(path.join(install, '.env'), { force: true });
    try {
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('.env 缺失');
      const env = readFileSync(path.join(install, '.env'), 'utf8');
      // 库地址按目录里实际的 .db 推出来，密钥/密码换成真随机值（不留模板占位）
      expect(env).toContain('DATABASE_URL="file:./data/cloudctl.db"');
      expect(env).not.toContain('please-generate-a-32-byte-random-secret');
      expect(env).not.toContain('change-me-please');
      expect(env).toMatch(/^JWT_SECRET="[0-9a-f]{64}"$/m);
      expect(env).toMatch(/^ADMIN_PASSWORD="[A-Za-z0-9]{16}"$/m);
      // 端口沿用包内 .env.example（测试里设成同一个端口），健康检查才可能通过
      expect(env).toContain(`HTTP_PORT="${port}"`);
      const health = spawnSync('bash', ['-c', `curl -s --max-time 3 http://127.0.0.1:${port}/health`], {
        encoding: 'utf8',
      });
      expect(health.stdout).toContain('9.9.9');
    } finally {
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('.env 里已有 DATABASE_URL 时原样沿用，不重复追加', () => {
    const port = freePort();
    const rel = makeRelease({ version: '9.9.9' });
    const install = makeLegacyInstall(port);
    const envPath = path.join(install, '.env');
    writeFileSync(envPath, readFileSync(envPath, 'utf8') + 'DATABASE_URL="file:./data/custom.db"\n');
    const prismaLog = path.join(rel, 'prisma.log');
    writeFileSync(prismaLog, '');
    try {
      const r = runUpdate(rel, install, prismaLog);
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(prismaLog, 'utf8')).toContain('DATABASE_URL=file:./data/custom.db');
      const env = readFileSync(envPath, 'utf8');
      expect(env.match(/^DATABASE_URL=/gm)?.length).toBe(1);
    } finally {
      killApp();
      rmSync(rel, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });
});
