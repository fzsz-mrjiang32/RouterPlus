import { describe, expect, it } from 'vitest';
import { WsFrameTap, frameHeaderLength, framePayloadLength, mergeTapCounters } from '../src/proxy/ws-frames';

/** 构造一帧（fin=1，opcode 给定，payload 给定） */
function frame(opcode: number, payload: Buffer, masked = false): Buffer {
  const len = payload.length;
  const parts: Buffer[] = [];
  parts.push(Buffer.from([0x80 | opcode]));
  if (len < 126) {
    parts.push(Buffer.from([(masked ? 0x80 : 0) | len]));
  } else if (len < 65536) {
    parts.push(Buffer.from([(masked ? 0x80 : 0) | 126]));
    const b = Buffer.alloc(2);
    b.writeUInt16BE(len, 0);
    parts.push(b);
  } else {
    parts.push(Buffer.from([(masked ? 0x80 : 0) | 127]));
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(len), 0);
    parts.push(b);
  }
  if (masked) parts.push(Buffer.from([0x11, 0x22, 0x33, 0x44]));
  parts.push(payload);
  return Buffer.concat(parts);
}

describe('WebSocket 帧统计：单帧解析', () => {
  it('文本帧：opcode=text、帧数与字节数正确', () => {
    const tap = new WsFrameTap();
    const f = frame(1, Buffer.from('hello'));
    tap.push(f);
    const c = tap.counters();
    expect(c.frames).toBe(1);
    expect(c.bytes).toBe(f.length);
    expect(c.payloadBytes).toBe(5);
    expect(c.byOpcode.text).toBe(1);
  });

  it('二进制帧与 ping/pong 分别计数', () => {
    const tap = new WsFrameTap();
    tap.push(frame(2, Buffer.alloc(10)));
    tap.push(frame(9, Buffer.alloc(0)));
    tap.push(frame(10, Buffer.alloc(0)));
    const c = tap.counters();
    expect(c.frames).toBe(3);
    expect(c.byOpcode.binary).toBe(1);
    expect(c.byOpcode.ping).toBe(1);
    expect(c.byOpcode.pong).toBe(1);
    expect(c.payloadBytes).toBe(10);
  });

  it('掩码帧（客户端→上游）也能正确跳过掩码键', () => {
    const tap = new WsFrameTap();
    const f = frame(1, Buffer.from('abcd'), true);
    tap.push(f);
    const c = tap.counters();
    expect(c.frames).toBe(1);
    expect(c.payloadBytes).toBe(4);
    expect(c.bytes).toBe(f.length);
  });

  it('126 扩展长度（>=126 字节负载）', () => {
    const tap = new WsFrameTap();
    const payload = Buffer.alloc(300, 0x41);
    const f = frame(1, payload);
    tap.push(f);
    const c = tap.counters();
    expect(c.frames).toBe(1);
    expect(c.payloadBytes).toBe(300);
  });

  it('127 扩展长度（>=65536 字节负载）', () => {
    const tap = new WsFrameTap();
    const payload = Buffer.alloc(70000, 0x42);
    tap.push(frame(2, payload));
    const c = tap.counters();
    expect(c.frames).toBe(1);
    expect(c.payloadBytes).toBe(70000);
    expect(c.byOpcode.binary).toBe(1);
  });
});

describe('WebSocket 帧统计：跨分片累积', () => {
  it('一帧被拆成多个 chunk 时只计一次，且不丢字节', () => {
    const tap = new WsFrameTap();
    const f = frame(1, Buffer.from('hello world'));
    // 逐字节喂入：最极端的拆包场景
    for (const b of f) tap.push(Buffer.from([b]));
    const c = tap.counters();
    expect(c.frames).toBe(1);
    expect(c.bytes).toBe(f.length);
    expect(c.payloadBytes).toBe(11);
    expect(c.byOpcode.text).toBe(1);
  });

  it('多个帧挤在一个 chunk 里全部识别', () => {
    const tap = new WsFrameTap();
    const buf = Buffer.concat([
      frame(1, Buffer.from('a')),
      frame(1, Buffer.from('bb')),
      frame(8, Buffer.alloc(0)),
    ]);
    tap.push(buf);
    const c = tap.counters();
    expect(c.frames).toBe(3);
    expect(c.byOpcode.text).toBe(2);
    expect(c.byOpcode.close).toBe(1);
    expect(c.payloadBytes).toBe(3);
  });

  it('帧头跨 chunk 且负载跨 chunk（部分到达）', () => {
    const tap = new WsFrameTap();
    const f = frame(2, Buffer.alloc(200, 0x7f));
    tap.push(f.subarray(0, 3)); // 帧头还没到齐（126 扩展长度需要 4 字节）
    expect(tap.counters().frames).toBe(0);
    tap.push(f.subarray(3, 100)); // 帧头齐了 + 部分负载
    expect(tap.counters().frames).toBe(1);
    expect(tap.counters().payloadBytes).toBe(200);
    tap.push(f.subarray(100)); // 剩余负载
    expect(tap.counters().frames).toBe(1);
    expect(tap.counters().bytes).toBe(f.length);
  });
});

describe('WebSocket 帧统计：辅助函数', () => {
  it('frameHeaderLength 覆盖三种长度编码', () => {
    expect(frameHeaderLength(Buffer.from([0x81, 0x05]))).toBe(2);
    expect(frameHeaderLength(Buffer.from([0x81, 0x7e]))).toBe(4);
    expect(frameHeaderLength(Buffer.from([0x81, 0x7f]))).toBe(10);
    // 掩码位再 +4
    expect(frameHeaderLength(Buffer.from([0x81, 0x85]))).toBe(6);
  });

  it('framePayloadLength 解析扩展长度', () => {
    expect(framePayloadLength(Buffer.from([0x81, 0x05]))).toBe(5);
    const ext = Buffer.from([0x81, 0x7e, 0x01, 0x2c]);
    expect(framePayloadLength(ext)).toBe(300);
  });

  it('mergeTapCounters 合并双向统计', () => {
    const pair = { c2u: new WsFrameTap(), u2c: new WsFrameTap() };
    pair.c2u.push(frame(1, Buffer.from('abc')));
    pair.u2c.push(frame(1, Buffer.from('defg')));
    pair.u2c.push(frame(9, Buffer.alloc(0)));
    const merged = mergeTapCounters(pair);
    expect(merged.frames).toBe(3);
    expect(merged.payloadBytes).toBe(7);
    expect(merged.byOpcode.text).toBe(2);
    expect(merged.byOpcode.ping).toBe(1);
    expect(merged.bytes).toBe(
      pair.c2u.counters().bytes + pair.u2c.counters().bytes,
    );
  });

  it('reset 清空统计', () => {
    const tap = new WsFrameTap();
    tap.push(frame(1, Buffer.from('x')));
    tap.reset();
    expect(tap.counters().frames).toBe(0);
    expect(tap.counters().bytes).toBe(0);
  });
});
