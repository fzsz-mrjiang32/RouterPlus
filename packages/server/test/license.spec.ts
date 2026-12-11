import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LicenseService } from '../src/version/license.service';

/** test/ → packages/server → packages → 仓库根 */
const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../../..');

describe('许可证：GPL-3.0 落实', () => {
  it('仓库根存在 LICENSE，且是 GPL v3 全文', () => {
    const text = readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    expect(text).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(text).toContain('Version 3, 29 June 2007');
    // 全文完整性：GPL-3.0 的标志性结尾段
    expect(text).toContain('why-not-lgpl.html');
  });

  it('LICENSE 含项目版权声明与标准免责条款', () => {
    const text = readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    expect(text).toContain('Copyright (C) 2026 RouterPlus++ contributors');
    expect(text).toContain('WITHOUT ANY WARRANTY');
  });

  it('三处 package.json 的 license 均为 GPL-3.0-or-later', () => {
    for (const rel of ['package.json', 'packages/server/package.json', 'packages/web/package.json']) {
      const pkg = JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8')) as { license?: string };
      expect(pkg.license, rel).toBe('GPL-3.0-or-later');
    }
  });

  it('LicenseService 返回元信息并读到全文', () => {
    const info = new LicenseService().info();
    expect(info.spdx).toBe('GPL-3.0-or-later');
    expect(info.name).toContain('GNU General Public License');
    expect(info.copyright).toContain('RouterPlus++');
    expect(info.url).toContain('gnu.org');
    expect(info.text).toBeTruthy();
    expect(info.text).toContain('GNU GENERAL PUBLIC LICENSE');
  });

  it('GraphQL 契约暴露 licenseInfo 字段', () => {
    const schema = readFileSync(path.join(ROOT, 'schema.gql'), 'utf8');
    expect(schema).toContain('licenseInfo: LicenseInfo!');
    expect(schema).toContain('type LicenseInfo');
    for (const field of ['spdx', 'name', 'copyright', 'url']) {
      expect(schema).toMatch(new RegExp(`${field}: String!`));
    }
  });
});
