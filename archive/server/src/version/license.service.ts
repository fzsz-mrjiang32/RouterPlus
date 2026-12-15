import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** 许可证元信息（关于页展示用） */
export interface LicenseInfo {
  /** SPDX 标识，如 GPL-3.0-or-later */
  spdx: string;
  /** 人类可读名称 */
  name: string;
  /** 版权声明行 */
  copyright: string;
  /** 项目主页 / 许可证官方地址 */
  url: string;
  /** LICENSE 全文；读不到时为 null，前端降级为只显示元信息 */
  text: string | null;
}

const SPDX = 'GPL-3.0-or-later';
const LICENSE_NAME = 'GNU General Public License v3.0 or later';
const COPYRIGHT = 'Copyright (C) 2026 RouterPlus++ contributors';
const LICENSE_URL = 'https://www.gnu.org/licenses/gpl-3.0.html';

/**
 * 许可证信息：元信息硬编码（与 package.json 的 license 字段一致），
 * 全文按需读仓库根 LICENSE（OTA 后 cwd 可能变化，用 tryResolveRepoPath 向上找）。
 * 文件缺失不报错——只返回元信息，避免关于页整块崩掉。
 */
@Injectable()
export class LicenseService {
  private readonly logger = new Logger(LicenseService.name);
  private cached: LicenseInfo | null = null;

  private licenseFile(): string | null {
    // LICENSE 在仓库根：从 cwd 与 __dirname 逐级上溯，覆盖源码直跑 / dist / 单目录部署
    const starts = [process.cwd(), __dirname];
    for (const start of starts) {
      let dir = start;
      for (let i = 0; i < 6; i += 1) {
        const candidate = path.join(dir, 'LICENSE');
        if (existsSync(candidate)) return candidate;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return null;
  }

  info(): LicenseInfo {
    if (this.cached) return this.cached;
    let text: string | null = null;
    const file = this.licenseFile();
    if (file) {
      try {
        text = readFileSync(file, 'utf8');
      } catch (e) {
        this.logger.warn(`读取 LICENSE 失败: ${String(e)}`);
      }
    }
    this.cached = { spdx: SPDX, name: LICENSE_NAME, copyright: COPYRIGHT, url: LICENSE_URL, text };
    return this.cached;
  }
}
