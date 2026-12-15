import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service';
import { TrafficService } from '../src/traffic/traffic.service';
import type { RecordInput } from '../src/traffic/traffic.service';

/**
 * v0.10.3 回归：爬虫七维特征必须落库。
 *
 * 历史 bug：`record()` 的 create data 里完全没有 crawlerScore/Label/Hits，
 * 前端 `parseCrawlerHits('{}')` 七维全 false → 雷达图多边形塌成一个点。
 *
 * 这里直接断言 create 的入参，锁死「写了」这件事本身；
 * 评分口径由 crawler.service.spec.ts 单独覆盖。
 */

function makeInput(over: Partial<RecordInput> = {}): RecordInput {
  return {
    method: 'GET',
    path: '/wp-login.php',
    query: null,
    reqHeaders: { 'user-agent': 'curl/8.0' },
    reqBody: null,
    reqContentType: null,
    status: 403,
    respHeaders: {},
    respBody: Buffer.from('forbidden'),
    respContentType: 'text/plain',
    durationMs: 12,
    matchedRuleId: null,
    upstreamUrl: null,
    clientIp: '8.8.8.8',
    ...over,
  };
}

function makeService(marks: { path: string; matchType: string }[] = []) {
  const create = vi.fn().mockImplementation((args: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 'row-1', ...args.data }),
  );
  const prisma = {
    trafficLog: { create },
    crawlerPathMark: { findMany: vi.fn().mockResolvedValue(marks) },
  } as unknown as PrismaService;
  const appConfig = { get: vi.fn().mockResolvedValue({ maskSensitiveBody: false }) };
  const service = new TrafficService(
    prisma,
    { isTextualContentType: () => true } as never,
    appConfig as never,
    {} as never,
    { list: async () => marks } as never,
  );
  return { service, create };
}

describe('TrafficService.record 爬虫特征落库（v0.10.3）', () => {
  it('create 入参必须携带 crawlerScore / crawlerLabel / crawlerHits', async () => {
    const { service, create } = makeService();
    await service.record(makeInput());
    expect(create).toHaveBeenCalledTimes(1);
    const data = (create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).toHaveProperty('crawlerScore');
    expect(data).toHaveProperty('crawlerLabel');
    expect(data).toHaveProperty('crawlerHits');
    expect(typeof data.crawlerScore).toBe('number');
    expect(['high', 'medium', 'low']).toContain(data.crawlerLabel);
    // hits 必须是可解析的 JSON，且七维键齐全（前端雷达图直接读这七个键）
    const hits = JSON.parse(String(data.crawlerHits)) as Record<string, unknown>;
    for (const dim of ['response', 'body', 'request', 'ua', 'behavior', 'ipRange', 'geo']) {
      expect(hits).toHaveProperty(dim);
    }
  });

  it('爬虫路径 + 强反爬响应码 → 评分进入 medium 及以上', async () => {
    const { service, create } = makeService();
    await service.record(makeInput({ path: '/wp-login.php', status: 403 }));
    const data = (create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    // 403 属 SOFT 档（+25），路径命中 + 无浏览器头已计入请求侧；合计落在 medium 区间
    expect(Number(data.crawlerScore)).toBeGreaterThanOrEqual(40);
    expect(['high', 'medium']).toContain(data.crawlerLabel);
  });

  it('硬底响应码 999 → 评分不低于 65（high）', async () => {
    const { service, create } = makeService();
    await service.record(makeInput({ path: '/wp-login.php', status: 999 }));
    const data = (create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(Number(data.crawlerScore)).toBeGreaterThanOrEqual(65);
    expect(data.crawlerLabel).toBe('high');
  });

  it('手动标记路径参与评分（命中标记即请求侧命中）', async () => {
    const { service, create } = makeService([{ path: 'secret-api', matchType: 'prefix' }]);
    await service.record(makeInput({ path: '/secret-api/list', status: 200 }));
    const data = (create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    const hits = JSON.parse(String(data.crawlerHits)) as {
      request: { path: { hit: boolean; evidence: string } };
    };
    expect(hits.request.path.hit).toBe(true);
    expect(hits.request.path.evidence).toContain('手动标记');
  });

  it('评分异常不影响落库（crawler 字段降级为 null）', async () => {
    const { create } = makeService();
    // 让标记缓存抛错，模拟评分链路故障
    const broken = new TrafficService(
      {
        trafficLog: { create },
        crawlerPathMark: { findMany: vi.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      { isTextualContentType: () => true } as never,
      { get: vi.fn().mockResolvedValue({ maskSensitiveBody: false }) } as never,
      {} as never,
      {
        list: async () => {
          throw new Error('标记表损坏');
        },
      } as never,
    );
    const row = await broken.record(makeInput());
    // 落库仍然成功
    expect(row).not.toBeNull();
    const data = (create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.crawlerScore).toBeNull();
    expect(data.crawlerHits).toBeNull();
  });
});
