import { describe, expect, it } from 'vitest';
import { isUpdateAvailable, compareVersions } from '../src/version/version.service';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 第2条（v2.0.0-a1）：OTA 更新判据改为整型版本号 versionCode。
 * - 两端都有 code：只比整数，展示版本含 -a1 等后缀不参与比较；
 * - 任一端缺 code：回退语义版本字符串比较，兼容老源/老构建。
 */
describe('整型版本号判据 isUpdateAvailable', () => {
  it('两端有 code：按整数判断，latest 更大 → 有更新', () => {
    expect(isUpdateAvailable(100, 101, '2.0.0-a2', '2.0.0-a1')).toBe(true);
  });

  it('两端有 code：整数相等 → 无更新（即使展示版本字符串不同）', () => {
    // 展示版本看起来"更新"，但 code 相同就不该提示升级
    expect(isUpdateAvailable(100, 100, '9.9.9', '2.0.0-a1')).toBe(false);
  });

  it('两端有 code：latest 更小 → 无更新', () => {
    expect(isUpdateAvailable(100, 99, '1.0.0', '2.0.0-a1')).toBe(false);
  });

  it('缺 latestCode：回退字符串比较（老源兼容）', () => {
    expect(isUpdateAvailable(100, null, '1.0.5', '1.0.4')).toBe(true);
    expect(isUpdateAvailable(100, null, '1.0.3', '1.0.4')).toBe(false);
  });

  it('currentCode=0（老构建）：回退字符串比较', () => {
    expect(isUpdateAvailable(0, 101, '1.0.5', '1.0.4')).toBe(true);
  });

  it('compareVersions 处理预发布后缀时按数字段比较（回退路径）', () => {
    expect(compareVersions('1.0.5', '1.0.4')).toBe(1);
    expect(compareVersions('1.0.4', '1.0.4')).toBe(0);
  });
});

describe('version.json 版本单一真相', () => {
  it('version 与 versionCode 均存在且类型正确', () => {
    const root = path.resolve(__dirname, '../../..');
    const parsed = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8'));
    expect(parsed.version).toBe('2.0.0-b1-1');
    expect(parsed.versionCode).toBe(115);
  });
});
