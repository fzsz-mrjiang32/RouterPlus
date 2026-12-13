#!/usr/bin/env node
/**
 * OTA 发布打包（v0.11.8.1：删除签名环节，锁定 GitHub / gh-proxy 权威源）。
 *
 * 产物（默认 dist/ota/<version>/）：
 *   project.b64   项目源码 + 构建产物的 tar.gz 的 base64（不含 node_modules / data / .env）
 *   update.sh     更新脚本（脚本本体在 scripts/ota/update.sh）
 *   manifest.json { version, generatedAt, files{update.sh, project.b64} }
 *   RELEASE.md    发布说明
 *
 * 另更新仓库根目录 versions.json（应用内「检查更新」读的稳定元数据，随 main 分支发布）。
 *
 * 同时维护仓库根目录 versions.json（应用内「检查更新」读的稳定元数据）：
 * 更新 latest 并把本版本插入 versions 历史（去重、保留最近 20 条）。
 * 用法：node scripts/ota-release.mjs --changelog '本次更新说明'
 *
 * 信任模型：不再用 ed25519 签名（发布私钥在多变环境不可用）。运行端只从
 * GitHub / gh-proxy 权威域名拉取更新，并用 manifest 里的 sha256 校验内容完整性。
 *
 * 用法：
 *   node scripts/ota-release.mjs                       # 用 version.json 的版本
 *   node scripts/ota-release.mjs --version 0.11.8-rc1
 *   node scripts/ota-release.mjs --out dist/ota/custom
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const versionFile = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'));
const version = arg('version') || versionFile.version;
// 允许 semver 预发布后缀（如 0.11.8-rc1 / 2.0.0-a1），同时保持纯三段兼容。
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`版本号不合法: ${version}`);
  process.exit(1);
}
// 第2条：整型版本号是 OTA 更新的唯一判据；缺失时拒绝打包，避免发布出无法判断新旧的包。
const versionCodeArg = arg('version-code');
const versionCode = versionCodeArg ? Number.parseInt(versionCodeArg, 10) : versionFile.versionCode;
if (!Number.isInteger(versionCode) || versionCode <= 0) {
  console.error(`整型版本号 versionCode 不合法: ${versionCode}（version.json 需含正整数 versionCode）`);
  process.exit(1);
}

const outDir = path.resolve(root, arg('out', `dist/ota/${version}`));
mkdirSync(outDir, { recursive: true });

// ---------- 1) 打包（git archive：只带入库文件，天然排除 node_modules / data / .env） ----------
const tarPath = path.join(outDir, 'project.tar.gz');
const rawTar = path.join(outDir, 'project.tar');
console.log(`[1/5] 打包源码 v${version}`);

// 构建产物必须进包，否则更新完起不来（dist 一般在 .gitignore 里，git archive 带不上）
for (const rel of ['packages/server/dist/main.js', 'packages/web/dist/index.html']) {
  if (!existsSync(path.join(root, rel))) {
    console.error(`缺少 ${rel} —— 先执行 pnpm build 再打包`);
    process.exit(1);
  }
}
// 三层架构：Rust engine 二进制（release）必须进包，否则数据面起不来。
const engineBin = 'packages/engine/target/release/rpplus-engine';
if (!existsSync(path.join(root, engineBin))) {
  console.error(`缺少 ${engineBin} —— 先执行 pnpm build:engine 再打包`);
  process.exit(1);
}

try {
  // 先出未压缩 tar，再把 dist + engine 二进制追加进去，最后统一 gzip：
  // tar --append 不能直接作用于压缩包，且二次 tar -czf 会覆盖前一个包。
  execFileSync('git', ['archive', '--format=tar', '-o', rawTar, 'HEAD'], { cwd: root, stdio: 'inherit' });
  execFileSync('tar', ['-rf', rawTar, '-C', root, 'packages/server/dist', 'packages/web/dist'], { stdio: 'inherit' });
  execFileSync('tar', ['-rf', rawTar, '-C', root, engineBin], { stdio: 'inherit' });
  execFileSync('bash', ['-c', `gzip -9 -c ${JSON.stringify(rawTar)} > ${JSON.stringify(tarPath)}`], { stdio: 'inherit' });
} catch {
  console.error('打包失败：请在 git 仓库内执行，且至少有一次提交');
  process.exit(1);
} finally {
  try {
    execFileSync('rm', ['-f', rawTar]);
  } catch {
    /* 清理失败无所谓 */
  }
}

// ---------- 2) base64 ----------
console.log('[2/5] 生成 project.b64');
const b64 = readFileSync(tarPath).toString('base64');
const b64Path = path.join(outDir, 'project.b64');
writeFileSync(b64Path, b64);

// ---------- 3) update.sh ----------
console.log('[3/5] 复制 update.sh');
const scriptSrc = path.join(root, 'scripts/ota/update.sh');
if (!existsSync(scriptSrc)) {
  console.error(`缺少 ${scriptSrc}`);
  process.exit(1);
}
const scriptDst = path.join(outDir, 'update.sh');
copyFileSync(scriptSrc, scriptDst);
chmodSync(scriptDst, 0o644);

// ---------- 4) manifest + 自检 ----------
console.log('[4/5] 生成 manifest 并自检 sha256');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const updateSha = sha256(readFileSync(scriptDst));
const projectSha = sha256(Buffer.from(b64, 'utf8'));
const generatedAt = new Date().toISOString();

// 不再含 signature 字段；运行端靠权威源 + sha256 一致性保证安全。
// 第2条：加入 versionCode（整型）——运行端据此判断新旧，不再解析展示版本字符串。
const manifest = { version, versionCode, generatedAt, files: { 'update.sh': updateSha, 'project.b64': projectSha } };
const manifestPath = path.join(outDir, 'manifest.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// 自检：重新读回产物复算 sha256，确保 manifest 与落盘内容一致（防打包过程损坏）
const ok =
  sha256(readFileSync(scriptDst)) === manifest.files['update.sh'] &&
  sha256(readFileSync(b64Path)) === manifest.files['project.b64'];

const release = `# rpplus ${version}

- 展示版本：\`${version}\` · 整型版本号：\`${versionCode}\`（OTA 按此判断新旧）
- 产物：\`project.b64\` / \`update.sh\` / \`manifest.json\`
- 更新源：GitHub / gh-proxy 权威域名（运行端白名单校验，无需签名密钥）
- sha256：
  - update.sh  \`${updateSha}\`
  - project.b64 \`${projectSha}\`
- 自检（manifest 与落盘产物一致性）：${ok ? '通过' : '**失败**'}

## 部署端配置

运行端只需在「设置 → 更新源」填入权威源地址（如 GitHub raw 或 gh-proxy 镜像），
无需配置任何签名公钥。更新端会校验来源域名，并用 manifest 的 sha256 校验文件完整性。

## 更新源目录结构

\`\`\`
<OTA 源根地址>/
  manifest.json
  update.sh         # 运行端拉的就是这个文件名（GitHub Release 上的实际资产名）
  project.b64
\`\`\`

> v1.0.1 起运行端同时兼容 \`update.sh\` 与 \`update-script\` 两个名字
> （后者是对象存储时代的别名，WAF 对 .sh 后缀不友好才这么叫）。
> **GitHub Release 直接上传本目录的三个文件即可，不需要改名。**
> 历史上 v1.0.0 的 release 只有 \`update.sh\`，而当时的 deploy.sh 写死 \`update-script\`，
> 导致所有镜像 404、日志却只写「下载失败」——这个坑已在 deploy.sh 里修掉。
`;
writeFileSync(path.join(outDir, 'RELEASE.md'), release);

// ---------- 5) 维护仓库根目录 versions.json（应用内检查更新的稳定元数据） ----------
// 关键：应用内 OTA 从 raw.githubusercontent.com/<repo>/main/versions.json 读取最新版本，
// 而不是带 tag 的 release 资产目录（那里没有 version.json）。每次发版必须同步更新此文件。
console.log('[5/5] 更新仓库根目录 versions.json');
const versionsPath = path.join(root, 'versions.json');
const releaseTag = `v${version}`;
const changelogArg = arg('changelog');
let entry = { version, versionCode, tag: releaseTag, releasedAt: generatedAt, changelog: changelogArg || '' };
let versionsDoc = { latest: entry, versions: [] };
try {
  if (existsSync(versionsPath)) {
    const parsed = JSON.parse(readFileSync(versionsPath, 'utf8'));
    if (parsed && Array.isArray(parsed.versions)) {
      // 幂等：同 versionCode 已存在时保留其 releasedAt / changelog，
      // 否则重复打包会因为时间戳变化让 HEAD 与工作区 versions.json 不一致。
      const existing = parsed.versions.find((v) => v && v.versionCode === versionCode);
      if (existing) {
        entry = {
          version,
          versionCode,
          tag: typeof existing.tag === 'string' ? existing.tag : releaseTag,
          releasedAt: typeof existing.releasedAt === 'string' ? existing.releasedAt : generatedAt,
          changelog: changelogArg || (typeof existing.changelog === 'string' ? existing.changelog : ''),
        };
      }
      const rest = parsed.versions.filter((v) => v && v.versionCode !== versionCode);
      versionsDoc = { latest: entry, versions: [entry, ...rest].slice(0, 20) };
    }
  }
} catch {
  // versions.json 损坏时以本次版本重建，不阻塞发布
}
writeFileSync(versionsPath, `${JSON.stringify(versionsDoc, null, 2)}\n`);

console.log('');
console.log(`版本      ${version} (versionCode=${versionCode})`);
console.log(`产物目录  ${outDir}`);
console.log(`update.sh ${updateSha}`);
console.log(`project   ${projectSha}`);
console.log(`自检      ${ok ? '通过' : '失败'}`);
if (!ok) {
  console.error('自检失败：manifest 与落盘产物不一致，不要发布。');
  process.exit(1);
}
