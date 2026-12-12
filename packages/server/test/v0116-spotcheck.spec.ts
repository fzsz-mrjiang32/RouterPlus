import { describe, expect, it, vi } from 'vitest';
import { API_SCOPES, API_SCOPE_IDS, ApiKeyService, isValidScope, scopeAllows } from '../src/api-keys/api-key.service';
import { TrafficService } from '../src/traffic/traffic.service';
import { PluginKernelService } from '../src/plugins/kernel/plugin-kernel.service';
import { PLUGIN_DEFS } from '../src/plugins/plugin.service';

/**
 * v0.11.6 功能抽检：把本轮改动按「用户可感知的行为」钉住。
 *
 * 1. API 权限从 5 条细化到分组目录，且支持通配与改权限（旧密钥不用删了重建）
 * 2. 概览流量卡按小时给出 bytesIn / bytesOut（条形图的数据来源）
 * 3. 除 boeyu 外插件全部内嵌，且每个插件都声明了真实的切点
 */

// ---------------------------------------------------------------- API 权限

function makeKeyService() {
  const update = vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({
      id: 'k1',
      name: 'ops',
      prefix: 'npk_abcd',
      keyHash: 'x',
      scopes: data.scopes ?? '[]',
      enabled: true,
      note: null,
      lastUsedAt: null,
      expiresAt: null,
      createdAt: new Date(),
    }),
  );
  const create = vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({
      id: 'k2',
      name: data.name,
      prefix: 'npk_efgh',
      keyHash: 'x',
      scopes: data.scopes,
      enabled: true,
      note: null,
      lastUsedAt: null,
      expiresAt: null,
      createdAt: new Date(),
    }),
  );
  const prisma = { apiKey: { update, create, findMany: vi.fn().mockResolvedValue([]) } };
  return { svc: new ApiKeyService(prisma as never), update, create };
}

describe('抽检 1：API 权限细化', () => {
  it('权限位从 5 条扩到 18 条，且每条都带分组', () => {
    expect(API_SCOPES.length).toBe(18);
    for (const sc of API_SCOPES) {
      expect(sc.id).toMatch(/^[a-z]+:[a-z]+$/);
      expect(sc.group).toBeTruthy();
      expect(sc.label).toBeTruthy();
      expect(sc.hint).toBeTruthy();
    }
    // 旧密钥的 5 个权限位必须原样保留，否则升级后老密钥直接失效
    for (const old of ['sessions:read', 'sessions:write', 'traffic:read', 'policy:read', 'policy:write']) {
      expect(API_SCOPE_IDS).toContain(old);
    }
  });

  it('高风险动作拆成独立权限位', () => {
    // 以前给了 traffic:read 就能看正文、给了 sessions:write 就能封任意会话
    expect(API_SCOPE_IDS).toContain('traffic:raw');
    expect(API_SCOPE_IDS).toContain('ipban:write');
    expect(API_SCOPE_IDS).toContain('waf:write');
    expect(API_SCOPE_IDS).toContain('rules:write');
    expect(API_SCOPE_IDS).toContain('audit:read');
  });

  it('scopeAllows：精确 / 资源通配 / 全量通配', () => {
    expect(scopeAllows(['traffic:read'], 'traffic:read')).toBe(true);
    expect(scopeAllows(['traffic:read'], 'traffic:raw')).toBe(false);
    expect(scopeAllows(['traffic:*'], 'traffic:raw')).toBe(true);
    expect(scopeAllows(['traffic:*'], 'sessions:read')).toBe(false);
    expect(scopeAllows(['*'], 'anything:at-all')).toBe(true);
    expect(scopeAllows([], 'traffic:read')).toBe(false);
  });

  it('isValidScope：目录内合法、未知权限与写错的通配都拒绝', () => {
    expect(isValidScope('traffic:read')).toBe(true);
    expect(isValidScope('*')).toBe(true);
    expect(isValidScope('traffic:*')).toBe(true);
    expect(isValidScope('nosuch:*')).toBe(false);
    expect(isValidScope('traffic:delete')).toBe(false);
    expect(isValidScope('  ')).toBe(false);
  });

  it('setScopes：去重后写库，旧密钥不用删了重建', async () => {
    const { svc, update } = makeKeyService();
    const view = await svc.setScopes('k1', ['traffic:read', 'traffic:read', ' traffic:raw ']);
    expect(update).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(update.mock.calls[0][0].data.scopes))).toEqual(['traffic:read', 'traffic:raw']);
    expect(view.scopes).toEqual(['traffic:read', 'traffic:raw']);
  });

  it('setScopes：写错权限位直接报错，而不是静默丢弃', async () => {
    const { svc, update } = makeKeyService();
    await expect(svc.setScopes('k1', ['traffic:read', 'traffic:drop'])).rejects.toThrow();
    await expect(svc.setScopes('k1', [])).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });

  it('create：通配权限可以创建，未知权限被过滤', async () => {
    const { svc, create } = makeKeyService();
    await svc.create({ name: 'ops', scopes: ['traffic:*', 'sessions:read', 'bogus:thing'] });
    expect(JSON.parse(String(create.mock.calls[0][0].data.scopes))).toEqual(['traffic:*', 'sessions:read']);
  });
});

// ---------------------------------------------------------------- 概览条形图数据

describe('抽检 2：概览流量按小时字节数（条形图数据源）', () => {
  it('hourly 每桶带 bytesIn / bytesOut，空桶为 0 而不是缺失', async () => {
    const now = Date.now();
    const logs = [
      { ts: new Date(now - 1000), method: 'GET', matchedRuleId: null, durationMs: 10, status: 200, path: '/a', reqSize: 1000, respSize: 20_000 },
      { ts: new Date(now - 2000), method: 'POST', matchedRuleId: 'r1', durationMs: 30, status: 404, path: '/b', reqSize: 500, respSize: 4500 },
    ];
    const prisma = {
      trafficLog: { findMany: vi.fn().mockResolvedValue(logs) },
      rule: { findMany: vi.fn().mockResolvedValue([]) },
      trafficBucket: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new TrafficService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    const s = await svc.stats(24);

    expect(s.hourly.length).toBe(24);
    for (const b of s.hourly) {
      expect(typeof b.bytesIn).toBe('number');
      expect(typeof b.bytesOut).toBe('number');
      expect(Number.isNaN(b.bytesIn)).toBe(false);
    }
    const last = s.hourly[s.hourly.length - 1];
    expect(last.bytesIn).toBe(1500);
    expect(last.bytesOut).toBe(24_500);
    // 汇总值与分桶之和一致，条形图和卡片数字不会互相打架
    expect(s.hourly.reduce((sum, b) => sum + b.bytesIn + b.bytesOut, 0)).toBe(s.bytesTotal);
  });

  it('没有流量时每桶都是 0，前端据此显示空态而不是报错', async () => {
    const prisma = {
      trafficLog: { findMany: vi.fn().mockResolvedValue([]) },
      rule: { findMany: vi.fn().mockResolvedValue([]) },
      trafficBucket: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new TrafficService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    const s = await svc.stats(24);
    expect(s.bytesTotal).toBe(0);
    expect(s.hourly.every((b) => b.bytesIn === 0 && b.bytesOut === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------- 插件内置与切点

describe('抽检 3：插件清单收敛为 boeyu + 真实切点', () => {
  // 第4条：原 6 个内置模块能力已写进内核，插件清单只剩 boeyu 一个模块；
  // boeyu 不再是「外部插件」概念——它与核心能力一样随代码分发。
  it('插件清单只有 boeyu，且不再区分内置/外部', () => {
    expect(PLUGIN_DEFS.map((d) => d.id)).toEqual(['identity.boeyu']);
    expect(PLUGIN_DEFS.filter((d) => d.builtin)).toHaveLength(1);
  });

  it('每个插件都有 UI binder 字段或明确不需要配置', () => {
    for (const def of PLUGIN_DEFS) {
      expect(Array.isArray(def.fields)).toBe(true);
      expect(Array.isArray(def.hooks)).toBe(true);
      expect(Array.isArray(def.listens)).toBe(true);
    }
  });

  it('至少 4 个切点有插件真实挂载（不是空转脚手架）', () => {
    const kernel = new PluginKernelService();
    kernel.onModuleInit();
    const snap = kernel.snapshot();
    const bound = snap.hooks.filter((h) => h.plugins.length > 0).map((h) => h.point);
    expect(bound).toContain('traffic:recorded');
    expect(bound).toContain('crawler:scored');
    expect(bound).toContain('ban:applied');
    expect(bound).toContain('identity:login');
  });

  it('声明的切点与内核实际挂载一致（前端徽标不会骗人）', () => {
    const kernel = new PluginKernelService();
    kernel.onModuleInit();
    const snap = kernel.snapshot();
    for (const def of PLUGIN_DEFS) {
      for (const point of def.hooks) {
        const slot = snap.hooks.find((h) => h.point === point);
        expect(slot?.plugins).toContain(def.id);
      }
    }
  });
});
