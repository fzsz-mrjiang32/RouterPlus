#!/usr/bin/env node
/**
 * 国家/地区候选表生成器。
 *
 * 为什么需要它：WAF 地域规则是「英文标准名全等匹配」（后端 geoKey 用 `country|region`
 * 小写全等），而候选值同时出现在三处：
 *   1. 前端选择器（用户看到的选项）
 *   2. 后端归一化（ip2region / ipwho.is 返回的国家码 → 标准英文名）
 *   3. 落库的规则值
 * 三处只要有一处不同步，规则就静默失效——界面显示「已添加秘鲁」，实际永远命不中。
 * 所以数据只存一份 `scripts/countries.json`，本脚本生成前后端两个常量文件，
 * 并由 `countries-consistency.spec.ts` 校验生成物与源数据一致（防手改漂移）。
 *
 * 用法：
 *   node scripts/gen-countries.mjs          # 重新生成
 *   node scripts/gen-countries.mjs --check  # 只校验，不写盘（CI / 单测用）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const srcPath = path.join(root, 'scripts/countries.json');
const checkOnly = process.argv.includes('--check');

const rows = JSON.parse(readFileSync(srcPath, 'utf8'));

// ---- 数据校验：重复 ISO 码 / 重复英文名会让「按码映射」与「按名匹配」互相打架 ----
const seenCode = new Map();
const seenEn = new Map();
for (const row of rows) {
  const code = String(row.code ?? '').trim().toUpperCase();
  const en = String(row.en ?? '').trim();
  const zh = String(row.zh ?? '').trim();
  if (!/^[A-Z]{2}$/.test(code)) throw new Error(`非法 ISO 码: ${JSON.stringify(row)}`);
  if (!en) throw new Error(`缺少英文名: ${code}`);
  if (!zh) throw new Error(`缺少中文名: ${code}`);
  if (seenCode.has(code)) throw new Error(`重复 ISO 码 ${code}（${seenCode.get(code)} / ${en}）`);
  if (seenEn.has(en.toLowerCase())) throw new Error(`重复英文名 ${en}（${seenEn.get(en.toLowerCase())} / ${code}）`);
  seenCode.set(code, en);
  seenEn.set(en.toLowerCase(), code);
}
// ISO 3166-1 现行 249 个；少太多说明数据被误删
if (rows.length < 240) throw new Error(`国家数量异常偏少：${rows.length}（应 ≥240）`);

const sorted = [...rows].sort((a, b) => a.en.localeCompare(b.en, 'en'));

const header = `// ⚠️ 自动生成，请勿手改。数据源：scripts/countries.json
// 重新生成：node scripts/gen-countries.mjs
`;

// ---- 前端：完整三元组，供选择器渲染与搜索 ----
const webOut = `${header}
/** ISO 3166-1 全量国家/地区（${sorted.length} 条），按英文名升序 */
export interface CountryRow {
  /** ISO 3166-1 alpha-2 */
  code: string;
  /** 与后端 IpGeo.country 同口径的英文标准名（匹配用） */
  en: string;
  /** 中文展示名 */
  zh: string;
}

export const COUNTRY_ROWS: readonly CountryRow[] = ${JSON.stringify(sorted, null, 2)};
`;

// ---- 后端：ISO 码 → 英文标准名，用于把本地库/云端结果归一化到同一口径 ----
const mapLines = sorted.map((r) => `  ${r.code}: ${JSON.stringify(r.en)},`).join('\n');
const serverOut = `${header}
/**
 * ISO 国家码 → 英文标准名（与 web/utils/countries.generated.ts 同源）。
 * ip2region 与 ipwho.is 返回的国家码经此映射后，与 WAF 规则里存的英文名严格同口径。
 */
export const COUNTRY_CODE_EN: Readonly<Record<string, string>> = {
${mapLines}
};

/** 英文标准名 → ISO 码（反查用：把规则里手填的英文名归一到标准写法） */
export const COUNTRY_EN_CODE: Readonly<Record<string, string>> = {
${sorted.map((r) => `  ${JSON.stringify(r.en)}: ${JSON.stringify(r.code)},`).join('\n')}
};
`;

const targets = [
  [path.join(root, 'packages/web/src/utils/countries.generated.ts'), webOut],
  [path.join(root, 'packages/server/src/common/countries.generated.ts'), serverOut],
];

let dirty = false;
for (const [file, content] of targets) {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    /* 首次生成 */
  }
  if (current === content) {
    console.log(`[gen-countries] 无需更新：${path.relative(root, file)}`);
    continue;
  }
  dirty = true;
  if (checkOnly) {
    console.error(`[gen-countries] 与数据源不一致：${path.relative(root, file)}`);
    continue;
  }
  writeFileSync(file, content, 'utf8');
  console.log(`[gen-countries] 已生成：${path.relative(root, file)}`);
}

if (checkOnly && dirty) {
  console.error('[gen-countries] 请执行 node scripts/gen-countries.mjs 重新生成');
  process.exit(1);
}
console.log(`[gen-countries] 共 ${sorted.length} 个国家/地区`);
