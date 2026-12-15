import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  AppConfigService,
  DEFAULT_DRAG_PRESS_MS,
  MAX_DRAG_PRESS_MS,
  MIN_DRAG_PRESS_MS,
  normalizeDragPressMs,
} from '../src/config/app-config.service';
import { CONFIG_EXPORT_FIELDS, buildConfigPayload, sanitizeIncoming } from '../src/config/config-export';

/**
 * v0.10.4 回归：长按拖拽门限可调。
 *
 * 历史问题：门限是硬编码常量（300ms → v0.10.3 改成 120ms）。
 * 每次调整都得改代码发版，且一个值不可能同时适配小屏、平板和戴手套场景。
 *
 * 现在门限存库（AppConfig.dragPressMs），设置页 40–600ms 可调，热生效。
 * 这里锁住三件事：
 * 1. 规范化：越界夹紧、脏值回退默认，绝不让非法值写进库；
 * 2. 链路：GraphQL input → service.update → 库字段 真的通；
 * 3. 备份：新字段进了导出白名单，换机器恢复不会丢用户手感。
 */

/* ---------------------------- 1. 规范化 ---------------------------- */

describe('normalizeDragPressMs', () => {
  it('合法值原样保留（含边界）', () => {
    expect(normalizeDragPressMs(120)).toBe(120);
    expect(normalizeDragPressMs(40)).toBe(MIN_DRAG_PRESS_MS);
    expect(normalizeDragPressMs(600)).toBe(MAX_DRAG_PRESS_MS);
    expect(normalizeDragPressMs('250')).toBe(250);
  });

  it('低于下限夹到 40，高于上限夹到 600', () => {
    // 10ms 几乎无法与「点按」区分，点卡片会直接进拖拽态
    expect(normalizeDragPressMs(10)).toBe(MIN_DRAG_PRESS_MS);
    expect(normalizeDragPressMs(0)).toBe(DEFAULT_DRAG_PRESS_MS);
    // 2000ms 就是「按下去没反应」，正是 v0.10.3 之前 300ms 抱怨的放大版
    expect(normalizeDragPressMs(2000)).toBe(MAX_DRAG_PRESS_MS);
  });

  it('脏值一律回退默认 120ms', () => {
    expect(normalizeDragPressMs(NaN)).toBe(DEFAULT_DRAG_PRESS_MS);
    expect(normalizeDragPressMs(null)).toBe(DEFAULT_DRAG_PRESS_MS);
    expect(normalizeDragPressMs(undefined)).toBe(DEFAULT_DRAG_PRESS_MS);
    expect(normalizeDragPressMs('')).toBe(DEFAULT_DRAG_PRESS_MS);
    expect(normalizeDragPressMs('abc')).toBe(DEFAULT_DRAG_PRESS_MS);
    expect(normalizeDragPressMs(-5)).toBe(DEFAULT_DRAG_PRESS_MS);
  });

  it('小数四舍五入到整毫秒（setTimeout 不接受小数语义）', () => {
    expect(normalizeDragPressMs(119.6)).toBe(120);
    expect(normalizeDragPressMs(88.2)).toBe(88);
  });
});

/* ---------------------------- 2. 读写链路 ---------------------------- */

function makeConfigPrisma(initial: Record<string, unknown> | null = null) {
  const row = initial
    ? { ...initial }
    : null;
  const update = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn().mockResolvedValue(undefined);
  const prisma = {
    appConfig: {
      findUnique: vi.fn().mockResolvedValue(row),
      create,
      update,
    },
  } as unknown as PrismaService;
  return { prisma, update, create };
}

/** 一份完整的库行（模拟已初始化的 singleton） */
function fullRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'singleton',
    upstreamBase: 'https://example.com',
    loginExpiredStatus: null,
    loginExpiredMessage: null,
    consolePath: '/_console',
    consoleEnabled: true,
    consolePort: 0,
    defaultProxy: true,
    theme: 'light',
    minErrorSamples: 20,
    bannedDefaultMethod: 'drop',
    banScope: 'user',
    otaBaseUrl: '',
    otaShareCode: '',
    cookieSecure: false,
    corsOrigins: '',
    trustedProxies: '',
    maskSensitiveBody: false,
    wafTrustedIps: '',
    deviceLookupEnabled: false,
    deviceLookupUrl: '',
    deviceLookupParamTemplate: 'deviceId={deviceId}',
    deviceLookupProtocol: 'ygk',
    deviceLookupUserFields: '',
    maxUploadBytes: 2097152,
    dragPressMs: 120,
    ...overrides,
  };
}

describe('AppConfigService.dragPressMs 读写', () => {
  it('库里有值时以库为准', async () => {
    const { prisma } = makeConfigPrisma(fullRow({ dragPressMs: 200 }));
    const svc = new AppConfigService(prisma);
    expect((await svc.get()).dragPressMs).toBe(200);
  });

  it('库里是脏值时读出来即已夹紧（老库 / 手改库不会被原样带出）', async () => {
    const { prisma } = makeConfigPrisma(fullRow({ dragPressMs: 9999 }));
    const svc = new AppConfigService(prisma);
    expect((await svc.get()).dragPressMs).toBe(MAX_DRAG_PRESS_MS);
  });

  it('update 会把夹紧后的值写进库', async () => {
    const { prisma, update } = makeConfigPrisma(fullRow());
    const svc = new AppConfigService(prisma);
    await svc.update({ dragPressMs: 5000 });
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.dragPressMs).toBe(MAX_DRAG_PRESS_MS);
  });

  it('未传该字段时保持原值（避免「只改别的设置」把门限重置成默认）', async () => {
    const { prisma, update } = makeConfigPrisma(fullRow({ dragPressMs: 260 }));
    const svc = new AppConfigService(prisma);
    const next = await svc.update({ minErrorSamples: 30 });
    expect(next.dragPressMs).toBe(260);
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.dragPressMs).toBe(260);
  });
});

/* ---------------------------- 3. 备份白名单 ---------------------------- */

describe('配置导出包含 dragPressMs', () => {
  it('新字段在 CONFIG_EXPORT_FIELDS 里（换机器恢复不丢手感）', () => {
    expect(CONFIG_EXPORT_FIELDS).toContain('dragPressMs');
  });

  it('buildConfigPayload 会把门限写进 payload', () => {
    const payload = buildConfigPayload(fullRow({ dragPressMs: 180 }) as never);
    expect(payload.config.dragPressMs).toBe(180);
  });

  it('sanitizeIncoming 白名单放行门限', () => {
    const out = sanitizeIncoming({
      version: 1,
      exportedAt: new Date().toISOString(),
      config: { dragPressMs: 300 },
    } as never);
    expect(out.dragPressMs).toBe(300);
  });
});
