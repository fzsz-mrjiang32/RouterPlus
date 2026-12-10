#!/usr/bin/env node
/**
 * OTA 发布打包 + 签名（生成更新源要的三个文件）。
 *
 * 产物（默认 dist/ota/<version>/）：
 *   project.b64   项目源码 + 构建产物的 tar.gz 的 base64（不含 node_modules / data / .env）
 *   update.sh     更新脚本（脚本本体在 scripts/ota/update.sh）
 *   manifest.json { version, generatedAt, files{update.sh, project.b64}, signature }
 *   RELEASE.md    发布说明（含公钥，方便部署端配置 OTA_SIGN_PUBKEY）
 *
 * 待签串与运行端逐字对齐（packages/server/src/ota/ota.controller.ts）：
 *   `${version}\n${generatedAt}\n${sha256(update.sh)}\n${sha256(project.b64)}`
 *
 * 用法：
 *   node scripts/ota-release.mjs                       # 用 version.json 的版本
 *   node scripts/ota-release.mjs --version 0.9.7
 *   node scripts/ota-release.mjs --key ~/.cloudctl/ota-sign-key.pem
 *   node scripts/ota-release.mjs --pubkey <base64 SPKI>   # 只校验，不写 RELEASE 里的"未匹配"警告
 *
 * 私钥查找顺序：--key → OTA_SIGN_KEY_FILE → ~/.cloudctl/ota-sign-key.pem → 自动生成（仅首次）
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 运行端内嵌的默认公钥环（与 ota.controller.ts 的 DEFAULT_OTA_SIGN_PUBKEY_B64 保持一致）。
 * 换钥匙时把新公钥追加进来，旧公钥保留，避免老实例验签失败。
 */
const DEFAULT_PUBKEYS_B64 = [
  'MCowBQYDK2VwAyEAro2arlRLmDl9coQlLlbEAe7n4O7PbS75ByxFnuCSUlg=',
  'MCowBQYDK2VwAyEAwW76yMhY/syZcNepd5lsaAlXNy+b39SjmheT33tH3QM=',
  // v0.11.1 起启用：发布密钥 ~/.cloudctl/ota-sign-key.pem 对应公钥
  'MCowBQYDK2VwAyEAbY+WNAzNS/2TNFQnIDw7coo5wK59WZzZYsPErsLxLfI=',
];

const root = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const version = arg('version') || JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).version;
// 允许 semver 预发布后缀（如 0.11.8-rc1 / 0.11.8-rc.1），同时保持纯三段兼容。
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`版本号不合法: ${version}`);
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

try {
  // 先出未压缩 tar，再把 dist 追加进去，最后统一 gzip：
  // tar --append 不能直接作用于压缩包，且二次 tar -czf 会覆盖前一个包。
  execFileSync('git', ['archive', '--format=tar', '-o', rawTar, 'HEAD'], { cwd: root, stdio: 'inherit' });
  execFileSync('tar', ['-rf', rawTar, '-C', root, 'packages/server/dist', 'packages/web/dist'], { stdio: 'inherit' });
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

// ---------- 4) 签名 ----------
console.log('[4/5] 签名 manifest');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const updateSha = sha256(readFileSync(scriptDst));
const projectSha = sha256(Buffer.from(b64, 'utf8'));
const generatedAt = new Date().toISOString();
const stringToSign = `${version}\n${generatedAt}\n${updateSha}\n${projectSha}`;

const keyPath = path.resolve(arg('key') || process.env.OTA_SIGN_KEY_FILE || path.join(homedir(), '.cloudctl/ota-sign-key.pem'));
let privateKey;
let createdKey = false;
if (existsSync(keyPath)) {
  privateKey = createPrivateKey(readFileSync(keyPath));
} else {
  console.log(`      未找到私钥，生成新的 ed25519 密钥对 → ${keyPath}`);
  const pair = generateKeyPairSync('ed25519');
  mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  privateKey = pair.privateKey;
  createdKey = true;
}

const signature = sign(null, Buffer.from(stringToSign, 'utf8'), privateKey).toString('base64');
const pubkeyB64 = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');

const manifest = { version, generatedAt, files: { 'update.sh': updateSha, 'project.b64': projectSha }, signature };
const manifestPath = path.join(outDir, 'manifest.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// ---------- 5) 自检 ----------
console.log('[5/5] 自检（按运行端口径复算）');
const pubkeysForVerify = arg('pubkey') ? [arg('pubkey')] : DEFAULT_PUBKEYS_B64;
const signedPayload = Buffer.from(
  `${manifest.version}\n${manifest.generatedAt}\n${manifest.files['update.sh']}\n${manifest.files['project.b64']}`,
  'utf8',
);
const ok = pubkeysForVerify.some((k) => {
  try {
    return verify(null, signedPayload, createPublicKey(`-----BEGIN PUBLIC KEY-----\n${k}\n-----END PUBLIC KEY-----`), Buffer.from(manifest.signature, 'base64'));
  } catch {
    return false;
  }
});

const matchesDefault = DEFAULT_PUBKEYS_B64.includes(pubkeyB64);
const release = `# cloudctl ${version}

- 产物：\`project.b64\` / \`update.sh\` / \`manifest.json\`
- 签名公钥（base64 SPKI）：\`${pubkeyB64}\`
- 是否在运行端内嵌密钥环中：${matchesDefault ? '是' : '**否**'}
- 自检（对 \`${matchesDefault ? '内嵌密钥环' : '指定'}公钥\`验签）：${ok ? '通过' : '**失败**'}

## 部署端配置

${
  matchesDefault
    ? '该公钥已在运行端内嵌密钥环里，无需额外配置。'
    : `本次用的签名密钥与运行端内嵌默认公钥不同。已部署实例需要把 \`OTA_SIGN_PUBKEY\` 设为：

\`\`\`
OTA_SIGN_PUBKEY=${pubkeyB64}
\`\`\`

（支持逗号分隔多把公钥，换钥匙期间新旧都能验。）`
}

## 更新源目录结构

\`\`\`
<OTA 源根地址>/
  manifest.json
  update-script     # = update.sh 的内容（WAF 对 .sh 后缀不友好，运行时走这个路径）
  project.b64
\`\`\`

> 注意：运行端拉脚本用的是 \`/update-script\`，不是 \`/update.sh\`。部署到对象存储时
> 需要把 \`update.sh\` 另存一份为 \`update-script\`（内容完全相同，哈希也相同）。
`;
writeFileSync(path.join(outDir, 'RELEASE.md'), release);

console.log('');
console.log(`版本      ${version}`);
console.log(`产物目录  ${outDir}`);
console.log(`update.sh ${updateSha}`);
console.log(`project   ${projectSha}`);
console.log(`公钥      ${pubkeyB64}${matchesDefault ? '（与内嵌默认一致）' : '（与内嵌默认不同）'}`);
console.log(`自检      ${ok ? '通过' : '失败'}`);
if (createdKey) {
  console.log('');
  console.log(`已生成新私钥：${keyPath}`);
  console.log('⚠️  新私钥签的包，运行端必须配置 OTA_SIGN_PUBKEY 才能验签通过（见 RELEASE.md）。');
}
if (!ok) {
  console.error('自检失败：manifest 与公钥不匹配，不要发布。');
  process.exit(1);
}
