import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 在「源码直跑 / 编译后 dist / monorepo 根目录启动 / 单目录部署」四种形态下
 * 都能定位到仓库内文件（config、seed 等），避免把 cwd 写死。
 */
export function resolveRepoPath(relative: string): string {
  const candidates = [
    path.resolve(process.cwd(), relative),
    path.resolve(process.cwd(), 'packages/server', relative),
    // dist/main.js -> packages/server
    path.resolve(__dirname, '..', relative),
    // src/common/* -> packages/server
    path.resolve(__dirname, '..', '..', relative),
    // 单目录部署：dist/src/common -> 项目根
    path.resolve(__dirname, '..', '..', '..', relative),
  ];
  for (const file of candidates) {
    if (existsSync(file)) return file;
  }
  throw new Error(`找不到文件 ${relative}，已尝试：\n${candidates.join('\n')}`);
}

/** 不抛错的版本，用于可选文件 */
export function tryResolveRepoPath(relative: string): string | null {
  try {
    return resolveRepoPath(relative);
  } catch {
    return null;
  }
}
