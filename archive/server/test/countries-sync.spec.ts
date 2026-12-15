import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { COUNTRY_CODE_EN } from '../src/common/countries.generated';

/**
 * 国家表同源校验：web 与 server 两份 countries.generated.ts 必须由
 * scripts/countries.json 生成出完全一致的 code → en 映射，
 * 否则「WAF 里选的国家」与「后端 geo 判定出的国家」会静默错配。
 */
const WEB_FILE = resolve(__dirname, '../../web/src/utils/countries.generated.ts');

function parseWebRows(): Array<{ code: string; en: string; zh: string }> {
  const src = readFileSync(WEB_FILE, 'utf8');
  const rows: Array<{ code: string; en: string; zh: string }> = [];
  const re = /"code":\s*"([^"]+)",\s*"en":\s*"([^"]+)",\s*"zh":\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    rows.push({ code: m[1], en: m[2], zh: m[3] });
  }
  return rows;
}

describe('countries.generated 同源校验', () => {
  const rows = parseWebRows();

  it('web 侧解析出全量 249 条国家/地区', () => {
    expect(rows.length).toBe(249);
  });

  it('code 唯一且为两位大写字母', () => {
    const codes = rows.map((r) => r.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect(c).toMatch(/^[A-Z]{2}$/);
  });

  it('server 的 COUNTRY_CODE_EN 与 web 逐条一致', () => {
    expect(Object.keys(COUNTRY_CODE_EN).length).toBe(rows.length);
    for (const r of rows) {
      expect(COUNTRY_CODE_EN[r.code], `code=${r.code}`).toBe(r.en);
    }
  });

  it('每行都有中文展示名', () => {
    for (const r of rows) expect(r.zh.trim().length, `code=${r.code}`).toBeGreaterThan(0);
  });

  it('关键常用国家映射固定（防止生成脚本改口径）', () => {
    expect(COUNTRY_CODE_EN.CN).toBe('China');
    expect(COUNTRY_CODE_EN.US).toBe('United States');
    expect(COUNTRY_CODE_EN.HK).toBe('Hong Kong');
    expect(COUNTRY_CODE_EN.TW).toBe('Taiwan');
    expect(COUNTRY_CODE_EN.JP).toBe('Japan');
    expect(COUNTRY_CODE_EN.DE).toBe('Germany');
  });
});
