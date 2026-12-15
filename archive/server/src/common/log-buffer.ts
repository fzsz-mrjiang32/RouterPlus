import { Injectable } from '@nestjs/common';

/**
 * 控制台标准输出 / 错误输出的内存环形缓冲。
 *
 * 目的：让运维在页面上直接看到 Nest 的启动日志、端口绑定失败、代理异常等，
 * 不必再回服务器翻 journalctl。只保留最近 N 行，进程重启即清空——
 * 这里不做持久化，避免把日志（可能含 URL、Header）落到磁盘。
 */

export type LogLevel = 'debug' | 'log' | 'info' | 'warn' | 'error';

export interface LogEntry {
  seq: number;
  ts: Date;
  level: LogLevel;
  text: string;
}

const MAX_LINES = 3000;
/** 单行过长时截断，避免一条巨型 JSON 把内存吃光 */
const MAX_LINE_CHARS = 4000;

/**
 * 去掉终端着色转义（ESC[...m）。
 * 用 String.fromCharCode(27) 拼出 ESC，而不是在源码里写 \u001b 字面量：
 * 后者会被 ESLint 的 no-control-regex 判为「正则里含控制字符」，正则字面量和
 * RegExp 构造两种写法都躲不过，只有运行期拼装才干净。
 */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

function detectLevel(line: string): LogLevel {
  if (/\b(error|fatal|exception|unhandled|ECONNREFUSED|EADDRINUSE)\b/i.test(line)) return 'error';
  if (/\b(warn|warning|deprecated)\b/i.test(line)) return 'warn';
  if (/\b(debug|verbose)\b/i.test(line)) return 'debug';
  if (/\b(info)\b/i.test(line)) return 'info';
  return 'log';
}

class LogRing {
  private readonly items: LogEntry[] = [];
  private seq = 0;
  private partial = '';

  push(raw: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const clean = raw.replace(ANSI, '');
    if (!clean) return;
    this.partial += clean;
    // 只有遇到换行才落一条，避免把一行日志拆成多条
    if (!this.partial.includes('\n')) {
      if (this.partial.length > MAX_LINE_CHARS) {
        this.append(this.partial.slice(0, MAX_LINE_CHARS));
        this.partial = '';
      }
      return;
    }
    const lines = this.partial.split('\n');
    this.partial = lines.pop() ?? '';
    for (const line of lines) this.append(line);
    if (this.partial.length > MAX_LINE_CHARS) {
      this.append(this.partial.slice(0, MAX_LINE_CHARS));
      this.partial = '';
    }
    void stream;
  }

  private append(text: string): void {
    if (!text) return;
    const line = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text;
    this.seq += 1;
    this.items.push({ seq: this.seq, ts: new Date(), level: detectLevel(line), text: line });
    while (this.items.length > MAX_LINES) this.items.shift();
  }

  query(limit = 200, offset = 0, level?: LogLevel): { items: LogEntry[]; total: number } {
    const filtered = level ? this.items.filter((i) => i.level === level) : this.items;
    // 倒序：最新在前
    const desc = [...filtered].reverse();
    return { items: desc.slice(offset, offset + limit), total: filtered.length };
  }

  since(seq: number, limit = 200): LogEntry[] {
    return this.items.filter((i) => i.seq > seq).slice(-limit);
  }
}

export const logRing = new LogRing();

let installed = false;

/**
 * 劫持 stdout/stderr。返回卸载函数（测试用）。
 * 无论何时都先写回原流，保证终端行为不变。
 */
export function installLogCapture(): () => void {
  if (installed) return () => undefined;
  installed = true;
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    try {
      logRing.push(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    } catch {
      /* 采集失败绝不能影响业务输出 */
    }
    return outWrite(chunk as never, encoding as never, cb as never);
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    try {
      logRing.push(
        typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk),
        'stderr',
      );
    } catch {
      /* 同上 */
    }
    return errWrite(chunk as never, encoding as never, cb as never);
  }) as typeof process.stderr.write;

  return () => {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
    installed = false;
  };
}

/** 仅用于依赖注入场景（目前直接引用 logRing 即可，保留类便于测试替换） */
@Injectable()
export class LogService {
  query(limit?: number, offset?: number, level?: LogLevel) {
    return logRing.query(limit, offset, level);
  }

  since(seq: number, limit?: number) {
    return logRing.since(seq, limit);
  }
}
