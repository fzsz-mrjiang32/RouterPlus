import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 版本号单一真相。
 *
 * 仓库里原来有两份 version.json（根目录 + packages/server），构建脚本与发布脚本都读
 * **根目录**那份，server 那份没人读却要人手工同步——v1.0.2 就踩了一次：
 * 只改了 server 那份，构建出来 BUILD_VERSION 还是旧值，/health 上报旧版本，
 * OTA 的「重启后版本必须等于目标版本」校验会直接判失败。
 *
 * 所以：根 version.json 是唯一真相；server 那份已删除，若有人再加回来，必须与根一致。
 */

const ROOT = path.resolve(__dirname, '../../..');

describe('版本号单一真相', () => {
  it('根 version.json 可解析且形如 x.y.z', () => {
    const v = JSON.parse(readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version;
    expect(typeof v).toBe('string');
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('packages/server/version.json 不存在（避免两份不同步）', () => {
    expect(existsSync(path.join(ROOT, 'packages/server/version.json'))).toBe(false);
  });

  it('web 构建读到的版本与根一致（vite define 依赖同一份）', () => {
    const vite = readFileSync(path.join(ROOT, 'packages/web/vite.config.ts'), 'utf8');
    expect(vite).toContain("'../../version.json'");
  });
});
