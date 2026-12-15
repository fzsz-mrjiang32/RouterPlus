#!/usr/bin/env node
/**
 * GitHub Release 发布（标准化交付流程的第二步）。
 *
 * 前置：先跑 `pnpm release:ota --notes <file> --summary '<摘要>'`，
 *       它会产出 dist/ota/<version>/release-meta.json（发布契约）。
 *
 * 本脚本只做三件事，全部以 release-meta.json 为准，不在命令行里手敲 tag/name/资产：
 *   1. 创建 Release（tag / name / prerelease / body 全部来自契约）
 *   2. 上传 manifest.json / update.sh / project.b64 三件套
 *   3. 线上校验：Release 资产齐全 + raw versions.json 的 latest 版本一致
 *
 * token 优先级：GITHUB_TOKEN 环境变量 > git remote origin 里内嵌的 token。
 * 用法：node scripts/github-release.mjs [dist/ota/<version>]
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const argDir = process.argv[2];

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
    // https://<token>@github.com/... 或 https://<user>:<token>@github.com/...
    const m = url.match(/^https:\/\/([^@]+)@/);
    if (m) {
      const info = m[1];
      return info.includes(':') ? info.slice(info.indexOf(':') + 1) : info;
    }
  } catch {
    /* ignore */
  }
  return '';
}

const TOKEN = token();
if (!TOKEN) {
  console.error('未找到 GitHub token：请设置 GITHUB_TOKEN，或在 git remote origin 中内嵌 token。');
  process.exit(1);
}

// 定位 release-meta.json
let metaDir;
if (argDir) {
  metaDir = path.resolve(root, argDir);
} else {
  const versionFile = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'));
  metaDir = path.join(root, 'dist/ota', versionFile.version);
}
const metaPath = path.join(metaDir, 'release-meta.json');
if (!existsSync(metaPath)) {
  console.error(`缺少发布契约 ${metaPath} —— 先执行 pnpm release:ota --notes <file> --summary '<摘要>'`);
  process.exit(1);
}
const meta = JSON.parse(readFileSync(metaPath, 'utf8'));

// 从 git remote 解析 owner/repo
const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
const repoMatch = origin.match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?$/);
if (!repoMatch) {
  console.error(`无法从 origin 解析仓库: ${origin}`);
  process.exit(1);
}
const [, owner, repo] = repoMatch;
const API = `https://api.github.com/repos/${owner}/${repo}`;
// 资产上传必须走 uploads.github.com（api.github.com 的 /assets 只支持 GET/DELETE）
const UPLOADS = `https://uploads.github.com/repos/${owner}/${repo}`;
const headers = {
  Authorization: `token ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
};

async function api(url, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${typeof data === 'object' ? (data.message || JSON.stringify(data)) : data}`);
  }
  return data;
}

const body = readFileSync(path.resolve(root, meta.bodyFile), 'utf8');

console.log(`[1/4] 创建 Release ${meta.tag} (prerelease=${meta.prerelease})`);
let release;
try {
  // 幂等：同 tag 已存在则复用，并把标题 / 正文 / 预发布标记同步为本次契约（格式变更时自动纠正）
  release = await api(`${API}/releases/tags/${meta.tag}`);
  console.log(`  tag 已存在，复用 Release id=${release.id}`);
  release = await api(`${API}/releases/${release.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name: meta.name, body, prerelease: meta.prerelease }),
  });
  console.log(`  已同步标题/正文：${meta.name}`);
} catch {
  release = await api(`${API}/releases`, {
    method: 'POST',
    body: JSON.stringify({
      tag_name: meta.tag,
      name: meta.name,
      body,
      draft: false,
      prerelease: meta.prerelease,
    }),
  });
  console.log(`  新建 Release id=${release.id} ${release.html_url}`);
}

console.log('[2/4] 上传三件套资产（同名先删后传，保证幂等）');
// 先取当前资产列表：复用已存在 Release 时，同名资产直接 POST 会 422。
const currentAssets = (await api(`${API}/releases/${release.id}/assets`)) || [];
for (const asset of meta.assets) {
  if (!existsSync(asset.path)) {
    throw new Error(`资产不存在: ${asset.path}`);
  }
  const dup = currentAssets.find((a) => a.name === asset.name);
  if (dup) {
    await api(`${API}/releases/assets/${dup.id}`, { method: 'DELETE' });
  }
  const bytes = readFileSync(asset.path);
  const uploaded = await api(
    `${UPLOADS}/releases/${release.id}/assets?name=${encodeURIComponent(asset.name)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    },
  );
  console.log(`  ${uploaded.name} ${uploaded.size}B state=${uploaded.state}`);
}

console.log('[3/4] 线上校验 Release 资产');
const check = await api(`${API}/releases/tags/${meta.tag}`);
const assetNames = (check.assets || []).map((a) => a.name);
const missing = meta.assets.map((a) => a.name).filter((n) => !assetNames.includes(n));
if (missing.length) {
  throw new Error(`Release 缺少资产: ${missing.join(', ')}`);
}
console.log(`  资产齐全: ${assetNames.join(', ')}`);

console.log('[4/4] 校验 raw versions.json 的 latest');
const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/main/versions.json?t=${Date.now()}`;
const rawRes = await fetch(rawUrl);
if (!rawRes.ok) throw new Error(`拉取 versions.json 失败: HTTP ${rawRes.status}`);
const versionsDoc = JSON.parse(await rawRes.text());
if (!versionsDoc.latest || versionsDoc.latest.versionCode !== meta.versionCode) {
  throw new Error(
    `线上 versions.json latest.versionCode=${versionsDoc.latest?.versionCode}，期望 ${meta.versionCode} —— 确认 main 已推送`,
  );
}
console.log(`  线上 latest=${versionsDoc.latest.version} (${versionsDoc.latest.versionCode}) ✓`);

console.log('');
console.log(`发布完成: ${release.html_url}`);
