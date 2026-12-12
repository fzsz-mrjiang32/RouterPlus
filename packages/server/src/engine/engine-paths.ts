import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 定位 Rust engine 二进制。
 *
 * 部署形态有三种，路径必须都能找到（与 scripts/start-engine.sh、scripts/ota-release.mjs 同一约定）：
 *   1. 仓库根启动：cwd=<root>            → packages/engine/target/release/rpplus-engine
 *   2. server 包启动：cwd=<root>/packages/server → ../.. 回到根
 *   3. dist 运行：__dirname=<root>/packages/server/dist/engine → ../../../.. 回到根
 * 另可用 ENGINE_BIN 显式覆盖（容器里二进制单独挂载时用）。
 */
export function resolveEngineBin(cwd = process.cwd(), dirname = __dirname): string | null {
  const override = typeof process.env.ENGINE_BIN === 'string' ? process.env.ENGINE_BIN.trim() : '';
  if (override && existsSync(override)) return path.resolve(override);

  const roots = [
    cwd,
    path.resolve(cwd, '..', '..'),
    path.resolve(dirname, '..', '..', '..'),
    path.resolve(dirname, '..', '..', '..', '..'),
  ];
  for (const root of roots) {
    for (const rel of [
      'packages/engine/target/release/rpplus-engine',
      'packages/engine/target/debug/rpplus-engine',
    ]) {
      const candidate = path.join(root, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** engine 数据面 / 控制面监听地址（可被环境变量覆盖，供测试与自定义部署使用） */
export function engineListenAddr(): string {
  return (process.env.ENGINE_LISTEN ?? '127.0.0.1:18080').trim();
}
export function engineControlAddr(): string {
  return (process.env.ENGINE_CONTROL ?? '127.0.0.1:19090').trim();
}

/** 由 127.0.0.1:18080 这样的地址拼出可 fetch 的 base URL */
export function controlBaseUrl(): string {
  const addr = engineControlAddr();
  return addr.startsWith('http') ? addr.replace(/\/+$/, '') : `http://${addr}`;
}
export function dataBaseUrl(): string {
  const addr = engineListenAddr();
  return addr.startsWith('http') ? addr.replace(/\/+$/, '') : `http://${addr}`;
}
