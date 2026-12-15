import { describe, expect, it, beforeEach } from 'vitest';
import { WsStatsService } from '../src/proxy/ws-stats.service';
import type { WsFrameCounters } from '../src/proxy/ws-frames';

const counters = (over: Partial<WsFrameCounters> = {}): WsFrameCounters => ({
  frames: 3,
  bytes: 120,
  payloadBytes: 90,
  byOpcode: { text: 2, ping: 1 },
  ...over,
});

describe('WebSocket 统计服务（二期）', () => {
  let svc: WsStatsService;

  beforeEach(() => {
    svc = new WsStatsService();
  });

  it('记录被拒/断开/重定向/握手 mock 的次数', () => {
    svc.recordOutcome('deny', { siteId: 's1', host: 'a.example', path: '/ws' });
    svc.recordOutcome('blocked', { siteId: 's1', host: 'a.example', path: '/ws' });
    svc.recordOutcome('drop', { siteId: 's1', host: 'a.example', path: '/ws' });
    svc.recordOutcome('redirect', { siteId: 's1', host: 'a.example', path: '/ws' });
    svc.recordOutcome('mock', { siteId: 's1', host: 'a.example', path: '/ws' });
    const s = svc.stats();
    expect(s.connections).toBe(5);
    expect(s.denied).toBe(2); // deny + blocked 都算拒绝
    expect(s.dropped).toBe(1);
    expect(s.redirected).toBe(1);
    expect(s.mocked).toBe(1);
    expect(s.active).toBe(0);
  });

  it('透传连接 open/close 维护 active，并累加帧与字节', () => {
    svc.openTunnel();
    expect(svc.stats().active).toBe(1);
    expect(svc.stats().tunneled).toBe(1);
    svc.closeTunnel({ siteId: 's1', host: 'h', path: '/ws', durationMs: 1500 }, counters());
    const s = svc.stats();
    expect(s.active).toBe(0);
    expect(s.frames).toBe(3);
    expect(s.bytes).toBe(120);
    expect(s.payloadBytes).toBe(90);
    expect(JSON.parse(s.byOpcode)).toEqual({ text: 2, ping: 1 });
  });

  it('多条连接的 opcode 计数累加', () => {
    svc.openTunnel();
    svc.closeTunnel({ siteId: 's1', host: 'h', path: '/ws', durationMs: 1 }, counters());
    svc.openTunnel();
    svc.closeTunnel(
      { siteId: 's1', host: 'h', path: '/ws', durationMs: 1 },
      counters({ frames: 1, bytes: 10, payloadBytes: 5, byOpcode: { binary: 1 } }),
    );
    const s = svc.stats();
    expect(s.frames).toBe(4);
    expect(JSON.parse(s.byOpcode)).toEqual({ text: 2, ping: 1, binary: 1 });
  });

  it('active 不会因为多余的 close 变成负数', () => {
    svc.closeTunnel({ siteId: null, host: 'h', path: '/', durationMs: 0 }, counters());
    expect(svc.stats().active).toBe(0);
  });

  it('最近连接倒序返回，且受上限约束', () => {
    for (let i = 0; i < 60; i++) {
      svc.recordOutcome('drop', { siteId: 's1', host: `h${i}`, path: '/ws' });
    }
    const list = svc.list(5);
    expect(list).toHaveLength(5);
    expect(list[0].host).toBe('h59'); // 最新在前
    expect(svc.list(100)).toHaveLength(50); // 环形缓冲上限
  });

  it('reset 清空全部统计', () => {
    svc.openTunnel();
    svc.closeTunnel({ siteId: 's1', host: 'h', path: '/ws', durationMs: 1 }, counters());
    svc.reset();
    const s = svc.stats();
    expect(s.connections).toBe(0);
    expect(s.frames).toBe(0);
    expect(svc.list(10)).toHaveLength(0);
  });
});
