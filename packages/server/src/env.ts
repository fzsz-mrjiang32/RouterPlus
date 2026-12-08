import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 统一从仓库根 .env 读取配置：
 * - 本地直跑：cwd = packages/server  → ../../.env
 * - 容器内：cwd = /app 或 packages/server → ./.env
 * 先加载先得，已存在的环境变量不会被覆盖。
 */
const candidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
];

for (const file of candidates) {
  if (existsSync(file)) dotenv.config({ path: file });
}
