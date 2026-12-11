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
    const total = os.totalmem();
    const free = os.freemem();
    const used = Math.max(0, total - free);
    return {
      cpuPercent: round1(cpuPercent),
      memUsedMb: round1(used / 1024 / 1024),
      memTotalMb: round1(total / 1024 / 1024),
      memPercent: total > 0 ? round1((used / total) * 100) : 0,
      loadAvg: os.loadavg().map(round1),
      uptimeSeconds: Math.floor(os.uptime()),
      platform: `${os.platform()} ${os.arch()}`,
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

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
