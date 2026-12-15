#!/usr/bin/env node
/**
 * 平台分发包（dist zip）打包。
 *
 * 产物命名：`dist-<versionCode>_linux_<arch>.zip`，如 `dist-116_linux_x86-64.zip`、`dist-116_linux_arm64.zip`。
 * 包内结构 = 部署根目录结构（与 OTA 的 project.tar.gz 一致，解压即得可运行目录）：
 *   仓库跟踪文件（git archive）+ packages/server/dist + packages/web/dist
 *   + Rust 五进程二进制 rust/target/<triplet>/release/rp-{bootstrap,sqlite,engine,panel,static}
 *
 * 用法：
 *   node scripts/dist-pack.mjs                    # 按 version.json 打 x86-64 + arm64
 *   node scripts/dist-pack.mjs --arch x86-64      # 只打一个架构
 *   node scripts/dist-pack.mjs --ref <commit>     # 指定源码提交（默认 HEAD）
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '..');

/** Rust 五进程二进制名（start-rust.sh 默认入口依赖全部五个） */
export const RUST_BINS = ['rp-bootstrap', 'rp-sqlite', 'rp-engine', 'rp-panel', 'rp-static'];

/** 架构 → 交叉编译输出目录（相对仓库根），二进制落点仍统一写 rust/target/release/ */
const ARCH_TARGET_DIR = {
  'x86-64': 'rust/target/release',
  arm64: 'rust/target/aarch64-unknown-linux-gnu/release',
};

/** 兼容旧导入名：映射为「该架构五进程目录」下的首个二进制，用于存在性判断 */
export const ENGINE_BIN = Object.fromEntries(
  Object.entries(ARCH_TARGET_DIR).map(([arch, dir]) => [arch, `${dir}/rp-bootstrap`]),
);

/** 包内二进制落点固定：start-rust.sh 只认 rust/target/release/ */
const RUST_DST_DIR = 'rust/target/release';

export function distAssetName(versionCode, arch) {
  return `dist-${versionCode}_linux_${arch}.zip`;
}

/**
 * 打一个架构的分发包。
 * @param {{versionCode:number, arch:'x86-64'|'arm64', ref?:string, outDir:string}} opts
 * @returns {{name:string, path:string, size:number}}
 */
export function packDist({ versionCode, arch, ref = 'HEAD', outDir }) {
  const srcDir = ARCH_TARGET_DIR[arch];
  if (!srcDir) throw new Error(`未知架构: ${arch}`);
  for (const bin of RUST_BINS) {
    const abs = path.join(root, srcDir, bin);
    if (!existsSync(abs)) {
      throw new Error(
        `缺少 ${arch} 的二进制 ${srcDir}/${bin}\n` +
          (arch === 'arm64'
            ? '先交叉编译：apt-get install -y gcc-aarch64-linux-gnu && rustup target add aarch64-unknown-linux-gnu && ' +
              'cd rust && CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc cargo build --release --target aarch64-unknown-linux-gnu'
            : '先执行 cd rust && cargo build --release'),
      );
    }
  }
  for (const rel of ['packages/server/dist/main.js', 'packages/web/dist/index.html']) {
    if (!existsSync(path.join(root, rel))) throw new Error(`缺少 ${rel} —— 先执行 pnpm build`);
  }

  mkdirSync(outDir, { recursive: true });
  const name = distAssetName(versionCode, arch);
  const outPath = path.join(outDir, name);
  const stage = mkdtempSync(path.join(os.tmpdir(), 'rp-dist-'));
  try {
    // 1) 源码（只含入库文件，天然排除 node_modules / data / .env）
    const tar = path.join(stage, 'src.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', tar, ref], { cwd: root, stdio: 'pipe' });
    execFileSync('tar', ['-xf', tar, '-C', stage], { cwd: root, stdio: 'pipe' });
    rmSync(tar, { force: true });

    // 2) 构建产物 + 对应架构的五进程二进制
    cpSync(path.join(root, 'packages/server/dist'), path.join(stage, 'packages/server/dist'), { recursive: true });
    cpSync(path.join(root, 'packages/web/dist'), path.join(stage, 'packages/web/dist'), { recursive: true });
    const dstDir = path.join(stage, RUST_DST_DIR);
    mkdirSync(dstDir, { recursive: true });
    for (const bin of RUST_BINS) {
      cpSync(path.join(root, srcDir, bin), path.join(dstDir, bin));
    }

    // 3) 压缩（-9 减小体积；保留可执行位）
    rmSync(outPath, { force: true });
    execFileSync('zip', ['-r', '-q', '-9', outPath, '.'], { cwd: stage, stdio: 'pipe' });
    return { name, path: outPath, size: statSync(outPath).size };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// 直接执行时作为 CLI 使用
if (import.meta.url === `file://${process.argv[1]}`) {
  const versionFile = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'));
  const versionCode = Number(arg('version-code', versionFile.versionCode));
  const archArg = arg('arch');
  const arches = archArg ? [archArg] : Object.keys(ARCH_TARGET_DIR);
  const outDir = path.resolve(root, arg('out', 'dist'));
  const ref = arg('ref', 'HEAD');
  for (const arch of arches) {
    const r = packDist({ versionCode, arch, ref, outDir });
    console.log(`${r.name}  ${(r.size / 1024 / 1024).toFixed(1)} MB  → ${r.path}`);
  }
}
