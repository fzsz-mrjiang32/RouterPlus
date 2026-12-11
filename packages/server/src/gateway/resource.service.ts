import { Injectable } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import os from 'node:os';

export interface ResourceSnapshot {
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  memPercent: number;
  loadAvg: number[];
  uptimeSeconds: number;
  platform: string;
  nodeVersion: string;
}

/**
 * RP++ 资源占用采集。
 *
 * - CPU 用两次 os.cpus() 累计时间差在短窗口内的增量计算占用率（纯同步、零依赖）；
 * - 内存用 os.totalmem/freeemem（系统口径）与 process.memoryUsage（进程口径）取系统口径；
 * - 全部只读系统接口，采集失败时返回 0，不影响界面。
 */
@Injectable()
export class ResourceService {
  private lastSample: { at: number; idle: number; total: number } | null = null;

  snapshot(): ResourceSnapshot {
    const cpuPercent = this.sampleCpu();
    // 容器感知：优先用 cgroup 限额（更贴近本实例实际可用资源），否则回落系统口径
    const cgMem = cgroupMemory();
    const total = cgMem?.limit ?? os.totalmem();
    const used = cgMem?.usage ?? Math.max(0, total - os.freemem());
    return {
      cpuPercent: round1(cpuPercent),
      memUsedMb: round1(used / 1024 / 1024),
      memTotalMb: round1(total / 1024 / 1024),
      memPercent: total > 0 ? round1((used / total) * 100) : 0,
      loadAvg: os.loadavg().map(round1),
      uptimeSeconds: Math.floor(os.uptime()),
      platform: `${os.platform()} ${os.arch()}${cgMem ? ' (cgroup)' : ''}`,
      nodeVersion: process.version,
    };
  }

  private sampleCpu(): number {
    let idle = 0;
    let total = 0;
    try {
      for (const cpu of os.cpus()) {
        for (const key of Object.keys(cpu.times) as Array<keyof typeof cpu.times>) {
          const value = cpu.times[key];
          total += value;
          if (key === 'idle') idle += value;
        }
      }
    } catch {
      return 0;
    }
    const now = Date.now();
    const last = this.lastSample;
    this.lastSample = { at: now, idle, total };
    if (!last || total <= last.total) return 0;
    const deltaTotal = total - last.total;
    const deltaIdle = idle - last.idle;
    if (deltaTotal <= 0) return 0;
    return Math.max(0, Math.min(100, (1 - deltaIdle / deltaTotal) * 100));
  }
}

/**
 * 读取 cgroup 内存限额与当前用量（容器感知）。
 * - cgroup v2：memory.max + memory.current
 * - cgroup v1：memory/memory.limit_in_bytes + memory.usage_in_bytes
 * 限额为 'max' 或超大值（>= 宿主总内存）时视为未限制，返回 null 走系统口径。
 */
function cgroupMemory(): { limit: number; usage: number } | null {
  try {
    const hostTotal = os.totalmem();
    // v2
    const v2Base = '/sys/fs/cgroup';
    const v2Max = readFirstLine(`${v2Base}/memory.max`);
    if (v2Max && v2Max !== 'max') {
      const limit = Number(v2Max);
      if (Number.isFinite(limit) && limit > 0 && limit < hostTotal) {
        const usage = Number(readFirstLine(`${v2Base}/memory.current`) ?? '0');
        if (Number.isFinite(usage)) return { limit, usage };
      }
    }
    // v1
    const v1Limit = Number(readFirstLine('/sys/fs/cgroup/memory/memory.limit_in_bytes') ?? '0');
    if (Number.isFinite(v1Limit) && v1Limit > 0 && v1Limit < hostTotal) {
      const usage = Number(readFirstLine('/sys/fs/cgroup/memory/memory.usage_in_bytes') ?? '0');
      if (Number.isFinite(usage)) return { limit: v1Limit, usage };
    }
  } catch {
    /* 非容器或无权限：忽略 */
  }
  return null;
}

function readFirstLine(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim().split('\n')[0]?.trim() ?? null;
  } catch {
    return null;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
