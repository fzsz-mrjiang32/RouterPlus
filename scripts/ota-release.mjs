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
 *   node scripts/ota-release.mjs --notes docs/releases/a10.md --summary '一行摘要'
 *   node scripts/ota-release.mjs                       # 用 version.json 的版本
 *   node scripts/ota-release.mjs --version 0.11.8-rc1
 *   node scripts/ota-release.mjs --out dist/ota/custom
 *
 * --notes       : 「本次更新」markdown 片段文件；渲染进 RELEASE.md 固定模板
 * --changelog   : 一行摘要，写入 versions.json + release-meta.json 的标题
 * --summary     : --changelog 的别名
 * 文案格式规范与交付步骤见 docs/release-process.md。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE_BIN, RUST_BINS, packDist } from './dist-pack.mjs';

const root = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// 发布参数统一在顶部解析，供文案渲染、versions.json 与 release-meta 共用。
// --notes 指向「本次更新」markdown 片段；--changelog 是一行摘要（写入 versions.json）。
const changelogArg = arg('changelog') || arg('summary');
const notesFile = arg('notes');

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
// 打包源码的提交（默认 HEAD）；发版后补包时可指定 release commit，保证包内源码与 tag 一致
const srcRef = arg('ref', 'HEAD');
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
// Rust 五进程二进制（release）必须进包，否则 pnpm start（start-rust.sh）起不来。
// 五进程默认入口从 rust/target/release 读取，OTA 包内保持相同相对路径。
const rustBinSrc = 'rust/target/release';
for (const bin of RUST_BINS) {
  if (!existsSync(path.join(root, rustBinSrc, bin))) {
    console.error(`缺少 ${rustBinSrc}/${bin} —— 先执行 cd rust && cargo build --release 再打包`);
    process.exit(1);
  }
}

try {
  // 先出未压缩 tar，再把 dist + 五进程二进制追加进去，最后统一 gzip：
  // tar --append 不能直接作用于压缩包，且二次 tar -czf 会覆盖前一个包。
  execFileSync('git', ['archive', '--format=tar', '-o', rawTar, srcRef], { cwd: root, stdio: 'inherit' });
  execFileSync('tar', ['-rf', rawTar, '-C', root, 'packages/server/dist', 'packages/web/dist'], { stdio: 'inherit' });
  execFileSync('tar', ['-rf', rawTar, '-C', root, ...RUST_BINS.map((b) => `${rustBinSrc}/${b}`)], { stdio: 'inherit' });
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
// 统一用 +08:00 时区的 ISO 时间：versions.json 的 releasedAt 与历史条目口径一致，
// 避免事后手工改时间戳（a9 曾因 UTC/本地混用需要补丁提交）。
const generatedAt = (() => {
  const d = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return d.toISOString().replace('Z', '+08:00');
})();

// 不再含 signature 字段；运行端靠权威源 + sha256 一致性保证安全。
// 第2条：加入 versionCode（整型）——运行端据此判断新旧，不再解析展示版本字符串。
const manifest = { version, versionCode, generatedAt, files: { 'update.sh': updateSha, 'project.b64': projectSha } };
const manifestPath = path.join(outDir, 'manifest.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// 自检：重新读回产物复算 sha256，确保 manifest 与落盘内容一致（防打包过程损坏）
const ok =
  sha256(readFileSync(scriptDst)) === manifest.files['update.sh'] &&
  sha256(readFileSync(b64Path)) === manifest.files['project.b64'];

// Release body 只写「本次更新」内容（--notes 文件原文），不再套固定模板、不写元数据块。
let notesText = '';
if (notesFile) {
  const notesPath = path.resolve(root, notesFile);
  if (!existsSync(notesPath)) {
    console.error(`缺少 --notes 文件: ${notesPath}`);
    process.exit(1);
  }
  notesText = readFileSync(notesPath, 'utf8').trim();
} else {
  notesText = changelogArg.trim() || '（本次更新说明未提供）';
}
writeFileSync(path.join(outDir, 'RELEASE.md'), `${notesText}\n`);

// ---------- 5) 维护仓库根目录 versions.json（应用内检查更新的稳定元数据） ----------
// 关键：应用内 OTA 从 raw.githubusercontent.com/<repo>/main/versions.json 读取最新版本，
// 而不是带 tag 的 release 资产目录（那里没有 version.json）。每次发版必须同步更新此文件。
console.log('[5/5] 更新仓库根目录 versions.json');
const versionsPath = path.join(root, 'versions.json');
// tag 只写版本号，不带 v 前缀（如 2.0.0-b1-1）
const releaseTag = version;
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

if (!ok) {
  console.error('自检失败：manifest 与落盘产物不一致，不要发布。');
  process.exit(1);
}

// ---------- 6) 平台分发包（dist zip） ----------
// 命名固定：dist-<versionCode>_linux_<arch>.zip（x86-64 / arm64），包内即部署根目录结构。
console.log('[6/6] 打包平台分发包 dist-<versionCode>_linux_<arch>.zip');
const distOutDir = path.resolve(root, arg('dist-out', 'dist'));
const distAssets = Object.keys(ENGINE_BIN).map((arch) => {
  const r = packDist({ versionCode, arch, ref: arg('ref', 'HEAD'), outDir: distOutDir });
  console.log(`  ${r.name}  ${(r.size / 1024 / 1024).toFixed(1)} MB`);
  return { name: r.name, path: r.path };
});

// release-meta.json：把「这次要发什么」固化成机器可读契约，
// scripts/github-release.mjs 只读它，不依赖对话里手敲的 tag / name / 资产列表。
const releaseMeta = {
  version,
  versionCode,
  tag: releaseTag,
  // 标题只写版本号：<version> (<versionCode>)
  name: `${version} (${versionCode})`,
  bodyFile: path.join(outDir, 'RELEASE.md'),
  // 含 semver 预发布后缀（如 -a10 / -b2 / -rc1）即标 prerelease；正式版为 false
  prerelease: /-[0-9A-Za-z.-]+$/.test(version),
  assets: [
    ...distAssets,
    // OTA 三件套：应用内「检查更新」仍按 manifest.json / update.sh / project.b64 拉取
    ...['manifest.json', 'update.sh', 'project.b64'].map((name) => ({
      name,
      path: path.join(outDir, name),
    })),
  ],
  generatedAt,
};
writeFileSync(path.join(outDir, 'release-meta.json'), `${JSON.stringify(releaseMeta, null, 2)}\n`);

console.log('');
console.log(`版本      ${version} (versionCode=${versionCode})`);
console.log(`产物目录  ${outDir}`);
console.log(`update.sh ${updateSha}`);
console.log(`project   ${projectSha}`);
console.log(`自检      ${ok ? '通过' : '失败'}`);
console.log(`发布契约  ${path.join(outDir, 'release-meta.json')}`);
