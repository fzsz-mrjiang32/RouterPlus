// 构建前生成 src/version/build-version.ts：把仓库根 version.json 的版本号烘焙进产物。
// 这样运行中的进程可以上报「自己构建时的版本」，OTA 脚本据此验证旧进程是否真的被重启。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
let version = '0.0.0-dev';
let versionCode = 0;
try {
  const parsed = JSON.parse(readFileSync(resolve(repoRoot, 'version.json'), 'utf8'));
  if (typeof parsed.version === 'string' && parsed.version.trim()) version = parsed.version.trim();
  // 第2条（v2.0.0-a1）：整型版本号是 OTA 更新的唯一判据，展示版本只用于 humans。
  if (Number.isInteger(parsed.versionCode)) versionCode = parsed.versionCode;
} catch {
  // version.json 不可读时保留默认值（构建仍需成功）
}
writeFileSync(
  resolve(here, '../src/version/build-version.ts'),
  `// 构建时自动生成：运行进程的构建版本（由 scripts/gen-build-version.mjs 维护，勿手改）。\n// 作用：/health 与版本接口上报「当前进程构建时的版本号」，OTA 后可验证旧进程是否真的重启了。\nexport const BUILD_VERSION = '${version}';\n// 整型版本号：OTA 只比较这个数字（展示版本含预发布后缀，不适合做大小比较）。\nexport const BUILD_VERSION_CODE = ${versionCode};\n`,
  'utf8',
);
process.stdout.write(`[gen-build-version] BUILD_VERSION=${version} BUILD_VERSION_CODE=${versionCode}\n`);
