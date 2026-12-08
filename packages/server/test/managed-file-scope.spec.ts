import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AssetService } from '../src/rules/asset.service';
import {
  ManagedFileService,
  normalizeScope,
} from '../src/rules/managed-file.service';

/**
 * v0.9.5 任务三：打通规则上传目录与文件管理（仅浏览层）。
 *
 * - ManagedFile 增加 scope 上传通道标记：files = 文件管理页；ruleAssets = 规则响应资产；
 * - list(scope) 按 scope 过滤，缺省返回全部（兼容旧调用方）；
 * - 磁盘仍是同一 rule-assets 目录，现有文件不迁移不移动（存量默认 files）。
 */

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let workDir = '';
let assets: AssetService;
let service: ManagedFileService;
const originalDataDir = process.env.DATA_DIR;

/** 内存版 Prisma：只实现 ManagedFileService 用到的表与方法（与 managed-file.spec 同款） */
function makeFakePrisma() {
  const files = new Map<string, Record<string, unknown>>();
  let cuid = 0;
  const id = (): string => `id${(cuid += 1)}`;
  return {
    files,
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
      groupBy: async () => [],
    },
    managedFolder: {
      findUnique: async () => null,
      create: async ({ data }: { data: { name: string } }) => ({ id: id(), createdAt: new Date(), name: data.name }),
      findMany: async () => [],
    },
    rule: {
      findMany: async () => [],
    },
  } as unknown as ConstructorParameters<typeof ManagedFileService>[0];
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), 'cloudctl-managed-scope-'));
  process.env.DATA_DIR = workDir;
  assets = new AssetService();
  service = new ManagedFileService(makeFakePrisma(), assets);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  rmSync(workDir, { recursive: true, force: true });
});

describe('normalizeScope（v0.9.5 上传通道清洗）', () => {
  it('ruleAssets 原样保留，其余一律回落 files', () => {
    expect(normalizeScope('ruleAssets')).toBe('ruleAssets');
    expect(normalizeScope('files')).toBe('files');
    expect(normalizeScope('')).toBe('files');
    expect(normalizeScope(undefined)).toBe('files');
    expect(normalizeScope('everything')).toBe('files');
  });
});

describe('ManagedFileService.scope（v0.9.5 浏览层打通）', () => {
  it('文件管理通道落 scope=files，规则资产通道落 scope=ruleAssets，磁盘同目录', async () => {
    const viaFiles = await service.upload('page.html', PNG_1PX, null, 'files');
    const viaRule = await service.upload('mock.html', PNG_1PX, null, 'ruleAssets');
    const filesMeta = await service.findByName(viaFiles.name);
    const ruleMeta = await service.findByName(viaRule.name);
    expect((filesMeta as { scope?: string }).scope).toBe('files');
    expect((ruleMeta as { scope?: string }).scope).toBe('ruleAssets');
    // 同一存储：两个通道的资产都能被 AssetService 读回（现有文件不迁移不移动）
    expect(assets.read(viaFiles.name)).not.toBeNull();
    expect(assets.read(viaRule.name)).not.toBeNull();
  });

  it('list(scope) 只返回对应通道；缺省返回全部（旧调用方兼容）', async () => {
    const filesRows = await service.list('files');
    const ruleRows = await service.list('ruleAssets');
    const allRows = await service.list();
    expect(filesRows.every((r) => r.scope === 'files')).toBe(true);
    expect(ruleRows.every((r) => r.scope === 'ruleAssets')).toBe(true);
    expect(filesRows.length).toBeGreaterThan(0);
    expect(ruleRows.length).toBeGreaterThan(0);
    expect(allRows.length).toBe(filesRows.length + ruleRows.length);
  });

  it('未传 scope 的上传（旧调用方）默认 files', async () => {
    const saved = await service.upload('legacy.txt', PNG_1PX);
    const meta = await service.findByName(saved.name);
    expect((meta as { scope?: string }).scope).toBe('files');
  });
});
