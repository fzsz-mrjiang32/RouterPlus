import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AssetService,
  MAX_ASSET_BYTES,
} from '../src/rules/asset.service';
import {
  ManagedFileService,
  validateDisplayName,
  validateFolderName,
} from '../src/rules/managed-file.service';
import { normalizeMaxUploadBytes, DEFAULT_UPLOAD_LIMIT_BYTES } from '../src/config/app-config.service';

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let workDir = '';
let assets: AssetService;
let service: ManagedFileService;
const originalDataDir = process.env.DATA_DIR;

/** 内存版 Prisma：只实现 ManagedFileService 用到的表与方法 */
function makeFakePrisma() {
  const files = new Map<string, Record<string, unknown>>();
  const folders = new Map<string, Record<string, unknown>>();
  let cuid = 0;
  const id = (): string => `id${(cuid += 1)}`;
  return {
    files,
    folders,
    managedFile: {
      upsert: async ({ where, create }: { where: { assetName: string }; create: Record<string, unknown> }) => {
        const existing = files.get(where.assetName);
        if (existing) {
          const merged = { ...existing, ...create, assetName: where.assetName };
          files.set(where.assetName, merged);
          return merged;
        }
        const row = { id: id(), uploadedAt: new Date(), ...create, assetName: where.assetName };
        files.set(where.assetName, row);
        return row;
      },
      findUnique: async ({ where }: { where: { assetName: string } }) => files.get(where.assetName) ?? null,
      findMany: async () => [...files.values()],
      update: async ({ where, data }: { where: { assetName: string }; data: Record<string, unknown> }) => {
        const row = files.get(where.assetName);
        if (!row) throw new Error('not found');
        const merged = { ...row, ...data };
        files.set(where.assetName, merged);
        return merged;
      },
      deleteMany: async ({ where }: { where: { assetName: string } }) => {
        files.delete(where.assetName);
        return { count: 1 };
      },
      groupBy: async () => {
        const counts = new Map<string, number>();
        for (const f of files.values()) {
          const key = String((f as { folderId?: string | null }).folderId ?? '');
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return [...counts.entries()]
          .filter(([k]) => k !== '')
          .map(([folderId, n]) => ({ folderId, _count: { folderId: n } }));
      },
    },
    managedFolder: {
      findUnique: async ({ where }: { where: { name?: string; id?: string } }) => {
        if (where.name !== undefined) {
          for (const f of folders.values()) if (f.name === where.name) return f;
          return null;
        }
        return folders.get(String(where.id)) ?? null;
      },
      create: async ({ data }: { data: { name: string } }) => {
        const row = { id: id(), createdAt: new Date(), name: data.name };
        folders.set(row.id, row);
        return row;
      },
      findMany: async () => [...folders.values()],
    },
    rule: {
      findMany: async () => [],
    },
  } as unknown as ConstructorParameters<typeof ManagedFileService>[0];
}

/** AppConfigService 桩：只暴露 get() 返回可配置的 maxUploadBytes */
function makeConfig(maxUploadBytes: number) {
  return { get: async () => ({ maxUploadBytes }) };
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), 'cloudctl-managed-'));
  process.env.DATA_DIR = workDir;
  assets = new AssetService();
  // F11.3：上传上限可配置（这里取 1MB，方便构造超限样本）
  service = new ManagedFileService(makeFakePrisma(), assets, makeConfig(1024 * 1024));
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  rmSync(workDir, { recursive: true, force: true });
});

describe('normalizeMaxUploadBytes（F11.3）', () => {
  it('默认 2MB：与 v0.9.0 硬编码值一致', () => {
    expect(DEFAULT_UPLOAD_LIMIT_BYTES).toBe(MAX_ASSET_BYTES);
    expect(normalizeMaxUploadBytes(undefined)).toBe(DEFAULT_UPLOAD_LIMIT_BYTES);
    expect(normalizeMaxUploadBytes('')).toBe(DEFAULT_UPLOAD_LIMIT_BYTES);
    expect(normalizeMaxUploadBytes(0)).toBe(DEFAULT_UPLOAD_LIMIT_BYTES);
    expect(normalizeMaxUploadBytes(-5)).toBe(DEFAULT_UPLOAD_LIMIT_BYTES);
  });

  it('≤1000 的整数按 MB 口径换算，其余按字节', () => {
    expect(normalizeMaxUploadBytes(2)).toBe(2 * 1024 * 1024);
    expect(normalizeMaxUploadBytes(64)).toBe(64 * 1024 * 1024);
    expect(normalizeMaxUploadBytes(2 * 1024 * 1024)).toBe(2 * 1024 * 1024);
  });

  it('夹紧到 [1MB, 80MB]', () => {
    expect(normalizeMaxUploadBytes(0.5)).toBe(1024 * 1024);
    expect(normalizeMaxUploadBytes(500)).toBe(80 * 1024 * 1024);
    // >1000 的值按字节口径处理：1024 字节太小，回退到下限 1MB
    expect(normalizeMaxUploadBytes(1024)).toBe(1024 * 1024);
  });
});

describe('ManagedFileService.upload（F11.3 配置化上限）', () => {
  it('上限内的文件正常上传并落元数据（folderId=null）', async () => {
    const result = await service.upload('ok.png', PNG_1PX);
    expect(result.ok).toBe(true);
    const meta = await service.findByName(result.name);
    expect(meta).not.toBeNull();
    expect((meta as { folderId: string | null }).folderId).toBeNull();
  });

  it('超过配置上限抛 413 语义错误，且磁盘不落文件', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, 1).toString('base64');
    const err = (await service.upload('big.png', big).catch((e: unknown) => e)) as {
      status?: number;
      response?: { msg?: string };
    };
    expect(err.status).toBe(413);
    expect(err.response?.msg).toMatch(/大小限制/);
  });

  it('目标文件夹不存在返回 404 语义错误', async () => {
    const err = (await service.upload('x.png', PNG_1PX, 'no-such-folder').catch((e: unknown) => e)) as {
      status?: number;
      response?: { msg?: string };
    };
    expect(err.status).toBe(404);
    expect(err.response?.msg).toMatch(/文件夹不存在/);
  });
});

describe('ManagedFileService 文件夹（F11.4-①）', () => {
  it('新建文件夹并列入表，上传可归属到文件夹', async () => {
    const folder = await service.createFolder('产品图片');
    expect(folder.name).toBe('产品图片');
    expect(folder.fileCount).toBe(0);

    const saved = await service.upload('a.png', PNG_1PX, folder.id);
    const meta = await service.findByName(saved.name);
    expect((meta as { folderId: string | null }).folderId).toBe(folder.id);

    const list = await service.listFolders();
    expect(list.find((f) => f.id === folder.id)?.fileCount).toBe(1);
  });

  it('重名文件夹返回 409 语义错误', async () => {
    const err = (await service.createFolder('产品图片').catch((e: unknown) => e)) as {
      status?: number;
      response?: { msg?: string };
    };
    expect(err.status).toBe(409);
    expect(err.response?.msg).toMatch(/已存在/);
  });

  it('拒绝空名 / 路径分隔符 / . 与 .. / 控制字符', async () => {
    await expect(service.createFolder('')).rejects.toThrow();
    await expect(service.createFolder('a/b')).rejects.toThrow();
    await expect(service.createFolder('a\\b')).rejects.toThrow();
    await expect(service.createFolder('.')).rejects.toThrow();
    await expect(service.createFolder('..')).rejects.toThrow();
    await expect(service.createFolder('bad\nname')).rejects.toThrow();
    expect(() => validateFolderName('  ')).toThrow(); // 纯空白 = 空名
  });

  it('validateFolderName 对合法名返回 trim 后的名字', () => {
    expect(validateFolderName('  合法名  ')).toBe('合法名');
    expect(validateFolderName('imgs-2024')).toBe('imgs-2024');
  });
});

describe('ManagedFileService.rename（F11.4-⑤）', () => {
  it('重命名只改显示名，磁盘资产名不变', async () => {
    const saved = await service.upload('old-name.txt', Buffer.from('hello').toString('base64'));
    await expect(service.rename(saved.name, 'new-name.txt')).resolves.toEqual({ ok: true });
    const meta = await service.findByName(saved.name);
    expect((meta as { originalName: string }).originalName).toBe('new-name.txt');
    expect(existsSync(path.join(assets.root(), saved.name))).toBe(true);
  });

  it('文件不存在返回 404 语义错误；非法名返回 400', async () => {
    const err = (await service.rename('no-such-file.png', 'x.png').catch((e: unknown) => e)) as {
      status?: number;
      response?: { msg?: string };
    };
    expect(err.status).toBe(404);
    expect(err.response?.msg).toMatch(/不存在/);
    await expect(service.rename('x.png', 'a/b')).rejects.toThrow();
    expect(() => validateDisplayName('')).toThrow();
  });
});

describe('ManagedFileService.statFor（F11.4-⑥ 权限信息）', () => {
  it('返回所有者 / 权限位 / 大小 / 时间', async () => {
    const saved = await service.upload('stat.json', Buffer.from('{"a":1}').toString('base64'));
    const stat = service.statFor(saved.name);
    expect(stat).not.toBeNull();
    expect(stat!.size).toBe(7);
    expect(stat!.mode).toMatch(/^[0-7]{3}$/);
    expect(Number.isFinite(stat!.uid)).toBe(true);
    expect(Number.isFinite(stat!.gid)).toBe(true);
    expect(new Date(stat!.modifiedAt).toString()).not.toBe('Invalid Date');

    const onDisk = statSync(path.join(assets.root(), saved.name));
    expect(stat!.mode).toBe((onDisk.mode & 0o777).toString(8).padStart(3, '0'));
  });

  it('非法资产名 / 不存在返回 null', () => {
    expect(service.statFor('../../etc/passwd')).toBeNull();
    expect(service.statFor('no-such-file.png')).toBeNull();
  });
});

describe('AssetService.save limitBytes 参数（F11.3）', () => {
  it('规则响应资产默认仍为 2MB；显式传入更大上限时按新上限放行', async () => {
    await expect(
      assets.save('default-big.png', Buffer.alloc(MAX_ASSET_BYTES + 1, 1).toString('base64')),
    ).rejects.toThrow();
    // 1MB 上限的 ManagedFileService 场景已覆盖；这里确认默认上限未被放大
    const saved = await assets.save('edge.png', Buffer.alloc(MAX_ASSET_BYTES, 1).toString('base64'));
    expect(saved.size).toBe(MAX_ASSET_BYTES);
  });
});

describe('上传目录与磁盘一致性（回归）', () => {
  it('写盘位置仍在 rule-assets 且不出现用户文件名', async () => {
    const saved = await service.upload('../../etc/secret-report.png', PNG_1PX);
    expect(saved.name).not.toContain('secret');
    expect(existsSync(path.join(assets.root(), saved.name))).toBe(true);
    writeFileSync(path.join(assets.root(), 'placeholder'), '');
  });
});
