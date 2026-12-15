import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

/**
 * 部署/迁移脚本契约（v1.0.1）。
 *
 * 这里最有价值的一条是「release 里只有 update.sh 时也能装」：
 * v1.0.0 的 release 资产名是 update.sh，而旧 deploy.sh 写死请求 update-script，
 * 结果每个镜像都 404、日志却只说「下载失败」，看起来像网络问题，实际是资产名不存在。
 * 光靠 grep 源码锁不住这类问题，所以这里起一个本地 HTTP 服务，把 deploy.sh 的
 * 下载链路真跑一遍（DEPLOY_DRY_RUN=1：只下载+校验，不安装、不重启）。
 */

const ROOT = path.resolve(__dirname, '../../..');
const DEPLOY = path.join(ROOT, 'scripts/deploy.sh');
const MIGRATE = path.join(ROOT, 'scripts/migrate-legacy.sh');
const UPDATE = path.join(ROOT, 'scripts/ota/update.sh');

const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

/** 造一个「已经装过」的最小目录：deploy.sh 只要求有 .env / package.json */
function makeInstallDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rp-install-'));
  writeFileSync(path.join(dir, 'package.json'), '{"name":"cloudctl-lab"}\n');
  writeFileSync(path.join(dir, '.env'), 'HTTP_PORT="18080"\nADMIN_PASSWORD="x"\nJWT_SECRET="y"\n');
  return dir;
}

/**
 * 静态文件服务：用 python3 -m http.server 而不是在测试进程里起 node 服务——
 * 因为下面用 spawnSync 跑 deploy.sh 会**阻塞事件循环**，同进程的 HTTP 服务根本
 * 应答不了，表现为 curl 一直等到超时（第一版就踩了这个坑）。
 */
function freePort(): number {
  for (let i = 0; i < 20; i++) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const r = spawnSync('bash', ['-c', `curl -s -o /dev/null --max-time 1 http://127.0.0.1:${port}/`]);
    if (r.status !== 0) return port; // 连不上 = 端口空闲
  }
  throw new Error('找不到空闲端口');
}

function startStaticServer(dir: string): { port: number; stop: () => void } {
  const port = freePort();
  const child = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', dir], {
    stdio: 'ignore',
  });
  // 等服务真的能应答再返回，避免 curl 撞在启动窗口上
  for (let i = 0; i < 50; i++) {
    const r = spawnSync('bash', ['-c', `curl -s -o /dev/null --max-time 1 http://127.0.0.1:${port}/manifest.json`]);
    if (r.status === 0) break;
    spawnSync('bash', ['-c', 'sleep 0.1']);
  }
  return { port, stop: () => child.kill('SIGKILL') };
}

function runDeploy(base: string, dir: string) {
  return spawnSync('bash', [DEPLOY], {
    env: {
      ...process.env,
      OTA_BASE: base,
      OTA_MIRROR: 'off',
      OTA_INTERACTIVE: '0',
      ROUTERPLUS_DIR: dir,
      DEPLOY_DRY_RUN: '1',
    },
    encoding: 'utf8',
    timeout: 90_000,
  });
}

describe('deploy.sh 下载链路（本地 HTTP 源）', () => {
  const scriptBody = '#!/usr/bin/env bash\necho fake-update-script\n';
  const goodManifest = JSON.stringify({
    version: '9.9.9',
    generatedAt: new Date().toISOString(),
    files: { 'update.sh': sha256(scriptBody), 'project.b64': sha256('x') },
  });

  /** 复刻 v1.0.0 的 release：只有 update.sh，没有 update-script */
  function serveGood(): { dir: string; srv: { port: number; stop: () => void } } {
    const dir = mkdtempSync(path.join(tmpdir(), 'rp-src-'));
    writeFileSync(path.join(dir, 'manifest.json'), goodManifest);
    writeFileSync(path.join(dir, 'update.sh'), scriptBody);
    return { dir, srv: startStaticServer(dir) };
  }

  it('release 只有 update.sh（没有 update-script）时也能通过校验', () => {
    const { dir, srv } = serveGood();
    const install = makeInstallDir();
    try {
      const r = runDeploy(`http://127.0.0.1:${srv.port}`, install);
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, out).toBe(0);
      expect(out).toContain('update-script 校验通过');
      // 资产名对了就不该先白跑一轮 update-script（少一次 404 往返）
      expect(out).not.toContain('资产不存在');
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('两种资产名都没有时，报错要说清是「资产不存在」而不是网络问题', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rp-src-'));
    writeFileSync(path.join(dir, 'manifest.json'), goodManifest);
    const srv = startStaticServer(dir);
    const install = makeInstallDir();
    try {
      const r = runDeploy(`http://127.0.0.1:${srv.port}`, install);
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, out).not.toBe(0);
      expect(out).toContain('资产不存在');
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });

  it('sha256 与 manifest 不一致时拒绝安装（非 0 退出）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rp-src-'));
    writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ version: '9.9.9', files: { 'update.sh': sha256('another-content'), 'project.b64': sha256('x') } }),
    );
    writeFileSync(path.join(dir, 'update.sh'), scriptBody);
    const srv = startStaticServer(dir);
    const install = makeInstallDir();
    try {
      const r = runDeploy(`http://127.0.0.1:${srv.port}`, install);
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, out).not.toBe(0);
      expect(out).toMatch(/sha256|不一致/);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(install, { recursive: true, force: true });
    }
  });
});

describe('脚本自身契约', () => {
  for (const f of [DEPLOY, MIGRATE, UPDATE, path.join(ROOT, 'scripts/start.sh')]) {
    it(`${path.basename(f)} 语法正确（bash -n）`, () => {
      expect(() => execFileSync('bash', ['-n', f], { stdio: 'pipe' })).not.toThrow();
    });
  }

  it('deploy.sh 同时尝试 update.sh 与 update-script 两种资产名', () => {
    const src = readFileSync(DEPLOY, 'utf8');
    expect(src).toMatch(/UPDATE_ASSETS=\(update\.sh update-script\)/);
    // 必须按 HTTP 状态码判定成功，否则 404 会被当成「网络失败」
    expect(src).toContain('%{http_code}');
    expect(src).toContain('资产不存在');
  });

  it('deploy.sh 支持 DEPLOY_DRY_RUN（只验下载链路）', () => {
    expect(readFileSync(DEPLOY, 'utf8')).toContain('DEPLOY_DRY_RUN');
  });

  it('deploy.sh 修 .env 时不覆盖已有值、不给弱口令补默认值', () => {
    const src = readFileSync(DEPLOY, 'utf8');
    // 只追加缺失键：靠 env_has 判断，不能出现无条件覆盖的 sed
    expect(src).toContain('if ! env_has "$k"');
    expect(src).toMatch(/DATABASE_URL\|ADMIN_PASSWORD\|JWT_SECRET/);
    // 废弃的验签键必须跳过，否则旧机器上的旧 .env.example 会把它们又加回来
    expect(src).toContain('OTA_ENFORCE_SIGNATURE|OTA_SIGN_PUBKEY');
  });

  it('migrate-legacy.sh 可执行，且具备搬家/单元迁移/回滚三件事', () => {
    const mode = statSync(MIGRATE).mode;
    expect(mode & 0o111, '缺少可执行位').toBeGreaterThan(0);
    const src = readFileSync(MIGRATE, 'utf8');
    expect(src).toContain('mv "$OLD" "$NEW"');
    expect(src).toContain('/etc/systemd/system/$NEW_UNIT');
    expect(src).toMatch(/rollback\(\)/);
    expect(src).toContain('--dry-run');
    // 搬家前必须停服务，否则 mv 会撞上正在写的库
    expect(src.indexOf('systemctl stop')).toBeLessThan(src.indexOf('mv "$OLD" "$NEW"'));
  });

  it('发布说明不再声称运行端只认 update-script', () => {
    const src = readFileSync(path.join(ROOT, 'scripts/ota-release.mjs'), 'utf8');
    expect(src).not.toMatch(/运行端拉脚本用的是/);
    expect(src).toContain('update.sh');
  });
});

/**
 * b3：消灭迁移边界——deploy/update 对齐 Rust 五进程 + dpkg 风格 TUI。
 * 这些断言锁住"行为不一致"不再回归：进程判据、启动入口、健康端点、版本置顶。
 */
describe('迁移边界一致性（Rust 五进程 / TUI / 版本置顶）', () => {
  const deploySrc = () => readFileSync(DEPLOY, 'utf8');
  const updateSrc = () => readFileSync(UPDATE, 'utf8');

  it('deploy.sh 用 whiptail/dialog 做 dpkg 风格菜单，并有降级', () => {
    const src = deploySrc();
    expect(src).toMatch(/whiptail/);
    expect(src).toMatch(/dialog/);
    expect(src).toContain('ui_menu()');
    // 无 TTY 时自动选默认，不卡 curl|bash
    expect(src).toContain('can_ask || { printf');
  });

  it('deploy.sh 下载带进度条（curl -#），且捕获 http_code', () => {
    const src = deploySrc();
    expect(src).toContain('curl -#');
    expect(src).toContain('%{http_code}');
    expect(src).toContain('CURL_PROGRESS_MODE');
  });

  it('deploy.sh 版本选择把最新正式版与测试版置顶', () => {
    const src = deploySrc();
    // 分类：stable / beta / alpha
    expect(src).toMatch(/return "stable"/);
    expect(src).toMatch(/return "beta"/);
    // 置顶标记与默认值优先级
    expect(src).toContain('★ 最新正式版');
    expect(src).toContain('★ 最新测试版');
    expect(src).toMatch(/default="\$\{stable_tag:-/);
  });

  it('deploy.sh 重启与健康检查对齐 Rust', () => {
    const src = deploySrc();
    expect(src).toContain('scripts/start-rust.sh');
    expect(src).toContain('/api/health');
    // 停服判据同时覆盖旧 NestJS 与 Rust
    expect(src).toMatch(/dist\/main\.js/);
    expect(src).toMatch(/rp-bootstrap/);
  });

  it('update.sh 按运行模式切换：Rust 五进程 vs 旧 NestJS', () => {
    const src = updateSrc();
    expect(src).toContain('detect_run_mode()');
    expect(src).toContain('rp-bootstrap');
    expect(src).toContain('scripts/start-rust.sh');
    // 停服判据是复合表达式（旧装机可能是任意一种）
    expect(src).toMatch(/dist\/main\.js\|rp-bootstrap/);
  });

  it('update.sh 健康端点优先 /api/health，Rust 模式跳过 prisma migrate', () => {
    const src = updateSrc();
    expect(src).toContain('http://127.0.0.1:$PORT/api/health');
    expect(src).toMatch(/跳过 prisma migrate/);
  });

  it('面板 /api/health 返回产品版本而非 workspace 版本', () => {
    const api = readFileSync(path.join(ROOT, 'rust/crates/rp-panel/src/api.rs'), 'utf8');
    expect(api).toContain('fn product_version()');
    expect(api).toContain('include_str!("../../../../version.json")');
    // 健康体里同时有 version 与 versionCode
    expect(api).toMatch(/"versionCode": version_code/);
    expect(api).toMatch(/"version": version/);
    const main = readFileSync(path.join(ROOT, 'rust/crates/rp-panel/src/main.rs'), 'utf8');
    expect(main).toContain('.route("/health", get(api::health))');
  });
});
