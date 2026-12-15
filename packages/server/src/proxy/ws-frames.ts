/**
 * WebSocket 帧级观测（v2.0.0-b2 二期）。
 *
 * 一期的边界是「只透传不解析帧」，所以连接起来之后完全看不见里面发生了什么：
 * 不知道有没有在收发、收了多少条、是文本还是二进制、是不是一直在 ping/pong。
 *
 * 二期补观测，但**仍然不改透传语义**：解析器只读帧头（2~14 字节），
 * 算出 opcode 与 payload 长度后直接跳过 payload，不缓冲、不改写、不重排任何字节。
 * 原始 socket 依然走 `pipe()` 原样转发，tap 只是旁挂的 data 监听器。
 *
 * 这样即使解析器写错了，最坏情况也只是「统计数字不对」，不会破坏连接。
 */

/** WebSocket opcode 名称表（RFC 6455） */
export const WS_OPCODES: Record<number, string> = {
  0: 'continuation',
  1: 'text',
  2: 'binary',
  8: 'close',
  9: 'ping',
  10: 'pong',
};

export interface WsFrameCounters {
  /** 帧数 */
  frames: number;
  /** 原始字节数（socket 上实际流转的字节，含帧头与掩码） */
  bytes: number;
  /** 负载字节数（不含帧头） */
  payloadBytes: number;
  /** 按 opcode 名称计数 */
  byOpcode: Record<string, number>;
}

/** 单帧帧头最大长度：2 基础 + 8 长度 + 4 掩码 */
const MAX_HEADER = 14;

/** 帧头长度：基础 2 字节 + 扩展长度（126→2 / 127→8）+ 掩码（4） */
export function frameHeaderLength(base: Buffer): number {
  if (base.length < 2) return 2;
  const len7 = base[1] & 0x7f;
  const masked = (base[1] & 0x80) !== 0;
  const ext = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
  return 2 + ext + (masked ? 4 : 0);
}

/** 从完整帧头解析 payload 长度 */
export function framePayloadLength(header: Buffer): number {
  const len7 = header[1] & 0x7f;
  if (len7 < 126) return len7;
  if (len7 === 126) return header.length >= 4 ? header.readUInt16BE(2) : 0;
  return header.length >= 10 ? Number(header.readBigUInt64BE(2)) : 0;
}

/**
 * 旁挂式帧统计器：`push(chunk)` 喂入原始字节，`counters()` 取当前统计。
 * 不持有 payload，内存占用恒定为 14 字节帧头缓冲。
 */
export class WsFrameTap {
  private header: Buffer = Buffer.alloc(0);
  private skip = 0;
  private state: WsFrameCounters = { frames: 0, bytes: 0, payloadBytes: 0, byOpcode: {} };

  counters(): WsFrameCounters {
    return { ...this.state, byOpcode: { ...this.state.byOpcode } };
  }

  reset(): void {
    this.header = Buffer.alloc(0);
    this.skip = 0;
    this.state = { frames: 0, bytes: 0, payloadBytes: 0, byOpcode: {} };
  }

  push(chunk: Buffer): void {
    if (!chunk || chunk.length === 0) return;
    this.state.bytes += chunk.length;
    let i = 0;
    while (i < chunk.length) {
      if (this.skip > 0) {
        const take = Math.min(this.skip, chunk.length - i);
        this.skip -= take;
        i += take;
        continue;
      }
      // 帧头长度依赖第 2 字节（扩展长度/掩码位），所以每补一段都要重算
      let need = frameHeaderLength(this.header);
      if (this.header.length < need) {
        const take = Math.min(need - this.header.length, chunk.length - i);
        if (take > 0) {
          this.header = this.header.length === 0
            ? Buffer.from(chunk.subarray(i, i + take))
            : Buffer.concat([this.header, chunk.subarray(i, i + take)]);
          i += take;
        }
        // 补完基础 2 字节后 need 可能变大（126/127 扩展长度、掩码键），继续补
        need = frameHeaderLength(this.header);
        if (this.header.length < need) {
          if (take === 0) break;
          continue;
        }
      }
      if (this.header.length > MAX_HEADER) {
        // 不该发生；一旦发生说明流已错位，停止解析但继续计字节
        this.header = Buffer.alloc(0);
        this.skip = 0;
        break;
      }
      const opcode = this.header[0] & 0x0f;
      const payload = framePayloadLength(this.header);
      const name = WS_OPCODES[opcode] ?? `op${opcode}`;
      this.state.frames++;
      this.state.payloadBytes += payload;
      this.state.byOpcode[name] = (this.state.byOpcode[name] ?? 0) + 1;
      this.skip = payload;
      this.header = Buffer.alloc(0);
    }
  }
}

/** 双向 tap 对：c2u = 客户端→上游，u2c = 上游→客户端 */
export interface WsTapPair {
  c2u: WsFrameTap;
  u2c: WsFrameTap;
}

/** 合并双向统计（用于落库/上报） */
export function mergeTapCounters(pair: WsTapPair): WsFrameCounters {
  const a = pair.c2u.counters();
  const b = pair.u2c.counters();
  const byOpcode: Record<string, number> = { ...a.byOpcode };
  for (const [k, v] of Object.entries(b.byOpcode)) byOpcode[k] = (byOpcode[k] ?? 0) + v;
  return {
    frames: a.frames + b.frames,
    bytes: a.bytes + b.bytes,
    payloadBytes: a.payloadBytes + b.payloadBytes,
    byOpcode,
  };
}
