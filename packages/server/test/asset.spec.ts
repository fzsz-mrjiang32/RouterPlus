import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ASSET_NAME_RE, AssetService, MAX_ASSET_BYTES, RULE_ASSETS_DIR_REL, generateAssetName } from '../src/rules/asset.service';
import { resolveDataDir } from '../src/config/app-config.service';

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let workDir = '';
let service: AssetService;
const originalDataDir = process.env.DATA_DIR;

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), 'cloudctl-asset-'));
  process.env.DATA_DIR = workDir;
  service = new AssetService();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  rmSync(workDir, { recursive: true, force: true });
});

describe('AssetService.save', () => {
  it('落到 DATA_DIR 下的 rule-assets 目录且文件名由服务端生成', async () => {
    // 单一事实来源：目录常量与实际落盘路径必须严格对齐（架构 §G.17/T02 验收⑫）
    expect(RULE_ASSETS_DIR_REL).toBe('data/rule-assets');
    expect(service.root()).toBe(path.join(resolveDataDir(), RULE_ASSETS_DIR_REL));
    const saved = await service.save('logo.png', PNG_1PX);
    expect(saved.size).toBe(Buffer.from(PNG_1PX, 'base64').length);
    expect(saved.contentType).toBe('image/png');
    expect(ASSET_NAME_RE.test(saved.name)).toBe(true);
    expect(saved.name.endsWith('.png')).toBe(true);
    // 用户提供的文件名绝不出现在磁盘路径里
    expect(saved.name).not.toContain('logo');
    expect(existsSync(path.join(service.root(), saved.name))).toBe(true);
  });

  it('忽略用户文件名中的路径与怪字符，只取扩展名', async () => {
    const saved = await service.save('../../etc/passwd.json', 'eyJhIjoxfQ==');
    expect(ASSET_NAME_RE.test(saved.name)).toBe(true);
    expect(saved.name.endsWith('.json')).toBe(true);
    expect(saved.name).not.toContain('..');
    expect(saved.name).not.toContain('passwd');
  });

  it('接受 data URL 前缀', async () => {
    const saved = await service.save('a.txt', 'data:text/plain;base64,aGVsbG8=');
    expect(saved.contentType).toBe('text/plain; charset=utf-8');
    expect(service.read(saved.name)?.toString('utf8')).toBe('hello');
  });

  it('无扩展名 / 白名单外扩展名 / 超限文件一律拒绝', async () => {
    await expect(service.save('noext', PNG_1PX)).rejects.toThrow();
    await expect(service.save('evil.exe', PNG_1PX)).rejects.toThrow();
    await expect(service.save('big.png', Buffer.alloc(MAX_ASSET_BYTES + 1).toString('base64'))).rejects.toThrow();
    await expect(service.save('empty.png', '')).rejects.toThrow();
  });
});

describe('AssetService.resolveAsset - 防目录逃逸', () => {
  it('拒绝带路径片段的资产名', () => {
    expect(service.resolveAsset('../../etc/passwd')).toBeNull();
    expect(service.resolveAsset('../../etc/passwd.png')).toBeNull();
    expect(service.resolveAsset('sub/dir.png')).toBeNull();
    expect(service.resolveAsset('..\\..\\windows\\win.ini')).toBeNull();
    expect(service.resolveAsset('/etc/passwd')).toBeNull();
    expect(service.resolveAsset('a.png%2f..%2fb.png')).toBeNull();
  });

  it('拒绝无扩展名 / 太短或太长的名字', () => {
    expect(service.resolveAsset('noext')).toBeNull();
    expect(service.resolveAsset('short.png')).toBeNull(); // 前缀不足 20 位
    expect(service.resolveAsset(`${'a'.repeat(41)}.png`)).toBeNull();
    expect(service.resolveAsset('')).toBeNull();
  });

  it('接受合法的 cuid.ext 且解析结果落在 rule-assets 内', async () => {
    const saved = await service.save('ok.png', PNG_1PX);
    const full = service.resolveAsset(saved.name);
    expect(full).not.toBeNull();
    expect(full?.startsWith(path.join(resolveDataDir(), RULE_ASSETS_DIR_REL) + path.sep)).toBe(true);
  });

  it('generateAssetName 呈 cuid 形状且每次不同', () => {
    const a = generateAssetName('png');
    const b = generateAssetName('png');
    expect(ASSET_NAME_RE.test(a)).toBe(true);
    expect(a).toMatch(/^c[a-z0-9]{24}\.png$/);
    expect(a).not.toBe(b);
  });
});

describe('AssetService.read / remove', () => {
  it('读回已保存内容；非法名与不存在返回 null', async () => {
    const saved = await service.save('data.json', Buffer.from('{"a":1}', 'utf8').toString('base64'));
    expect(service.read(saved.name)?.toString('utf8')).toBe('{"a":1}');
    expect(service.read('../../etc/passwd')).toBeNull();
    expect(service.read(generateAssetName('png'))).toBeNull();
  });

  it('remove 删除文件，重复删除不抛错', async () => {
    const saved = await service.save('tmp.txt', Buffer.from('bye', 'utf8').toString('base64'));
    service.remove(saved.name);
    expect(service.read(saved.name)).toBeNull();
    expect(() => service.remove(saved.name)).not.toThrow();
    expect(() => service.remove('../../etc/passwd')).not.toThrow();
  });
});
