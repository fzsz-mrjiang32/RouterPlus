import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppConfigService, normalizeConsolePath } from '../config/app-config.service';

/** 找到部署根目录的 .env（server 的 cwd 通常是 <root>/packages/server） */
export function resolveEnvFile(): string | null {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '..', '.env'),
    path.resolve(process.cwd(), '..', '.env'),
    path.resolve(__dirname, '..', '..', '..', '.env'),
    path.resolve(__dirname, '..', '..', '..', '..', '.env'),
  ];
  return candidates.find((f) => existsSync(f)) ?? null;
}

/** 写入或替换 KEY=VALUE（保留原文件其余行与顺序） */
export function upsertEnv(content: string, key: string, value: string): string {
  const line = `${key}="${value}"`;
  const re = new RegExp(`^\\s*${key}\\s*=.*$`, 'm');
  if (re.test(content)) return content.replace(re, line);
  const trimmed = content.endsWith('\n') || content === '' ? content : content + '\n';
  return `${trimmed}${line}\n`;
}

/**
 * 进程级配置（控制台路径 / 端口）与运行时配置（默认上游 / 主题）的写入。
 * 进程级参数改完必须重启，否则监听器与 express 路由前缀不会变。
 */
@Injectable()
export class SystemService {
  private readonly logger = new Logger(SystemService.name);
  private restarting = false;

  constructor(private readonly config: AppConfigService) {}

  async applyProcessConfig(patch: {
    consolePath?: string;
    consolePort?: number;
    consoleEnabled?: boolean;
  }): Promise<boolean> {
    const envFile = resolveEnvFile();
    if (!envFile) throw new Error('找不到 .env 文件，无法持久化进程级配置');

    let content = readFileSync(envFile, 'utf8');
    const before = content;
    const current = await this.config.get();

    if (patch.consolePath !== undefined) {
      const next = normalizeConsolePath(patch.consolePath);
      if (next !== current.consolePath) content = upsertEnv(content, 'CONSOLE_PATH', next);
    }
    if (patch.consolePort !== undefined && patch.consolePort !== current.consolePort) {
      content = upsertEnv(content, 'CONSOLE_PORT', String(Math.max(0, Math.trunc(patch.consolePort))));
    }
    if (patch.consoleEnabled !== undefined && patch.consoleEnabled !== current.consoleEnabled) {
      content = upsertEnv(content, 'CONSOLE_ENABLED', patch.consoleEnabled ? '1' : '0');
    }

    // consolePath / consolePort 是进程级参数，同时写库便于 UI 显示（get() 仍以 env 为准）
    await this.config.update({
      consolePath: patch.consolePath ?? current.consolePath,
      consolePort: patch.consolePort ?? current.consolePort,
      consoleEnabled: patch.consoleEnabled ?? current.consoleEnabled,
    });

    if (content === before) return false;
    writeFileSync(envFile, content, 'utf8');
    this.logger.log(`已更新 .env: ${envFile}`);
    return true;
  }

  async applyRuntimeConfig(patch: { upstreamBase?: string; defaultProxy?: boolean; theme?: string }): Promise<void> {
    const current = await this.config.get();
    await this.config.update({
      upstreamBase: patch.upstreamBase?.trim() || current.upstreamBase,
      defaultProxy: patch.defaultProxy ?? current.defaultProxy,
      theme: patch.theme === 'dark' ? 'dark' : patch.theme === 'light' ? 'light' : current.theme,
    });
  }

  /** 延迟重启（依赖 systemd 的 Restart=always 拉起） */
  scheduleRestart(delayMs = 700): void {
    if (this.restarting) return;
    this.restarting = true;
    this.logger.warn(`${delayMs}ms 后重启进程（由进程管理器拉起）`);
    setTimeout(() => {
      process.exit(0);
    }, delayMs).unref();
  }
}
