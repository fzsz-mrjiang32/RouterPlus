/**
 * 国家/地区候选表（v0.10.3 引入，v1.0.1 扩到全量）。
 *
 * 为什么需要它：WAF 地域规则原本是两个 `<el-input>` 手填 `country` / `region`，
 * 后端 `geoKey()` 做的是 `country|region` 小写全等匹配 —— 手填一个错字
 * （「中国大陆」vs「中国」、大小写、多余空格）整条规则就静默失效，
 * 而且界面上完全看不出来，属于最难排查的一类问题。
 *
 * 口径必须与 `ip-geo.ts` 返回的 `IpGeo.country` / `IpGeo.region` 一致：
 * 上游 ip2region / ipwho.is 的 country 会经 ISO 码归一化成**英文标准名**。
 * 所以候选表以英文名为准，中文名只作展示辅助，不参与匹配。
 *
 * v1.0.1：国家从 38 个「常用」扩到 ISO 3166-1 全量 249 个。
 * 数据源是 `scripts/countries.json`，由 `node scripts/gen-countries.mjs` 生成
 * `countries.generated.ts`——前后端同源，杜绝「界面有、匹配不上」。
 */

import { COUNTRY_ROWS } from './countries.generated';

export interface GeoOption {
  /** 匹配用值（与 IpGeo.country / region 同口径） */
  value: string;
  /** 展示名（中文） */
  label: string;
  /** ISO 3166-1 alpha-2 码：仅国家候选有，用于 CF 风格搜索 */
  code?: string;
  /** 旗帜 emoji：仅国家候选有 */
  flag?: string;
}

/**
 * 常用国家置顶：CF 风格选择器里 90% 的选择都落在这几个国家上，
 * 全量 249 条平铺会让「选中国」需要滚很久。置顶顺序固定，不随数据源变化。
 */
const PINNED_CODES = ['CN', 'HK', 'TW', 'MO', 'US', 'JP', 'KR', 'SG', 'RU', 'IN', 'VN', 'TH', 'MY', 'ID', 'PH', 'DE', 'FR', 'GB', 'NL', 'UA'];

/** ISO 3166-1 alpha-2 → 旗帜 emoji（区域指示符由码位偏移生成，无需逐条硬编码） */
export function flagOf(code: string): string {
  const cc = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

/**
 * 国家候选：常用国家置顶，其余按英文名升序（生成物已是升序）。
 * 全量 249 条，选择器内置搜索（中文 / 英文 / ISO 码）负责快速定位。
 */
export const COUNTRY_OPTIONS: readonly GeoOption[] = (() => {
  const byCode = new Map(COUNTRY_ROWS.map((row) => [row.code, row]));
  const pinned = PINNED_CODES.map((code) => byCode.get(code)).filter(
    (row): row is (typeof COUNTRY_ROWS)[number] => !!row,
  );
  const pinnedSet = new Set(pinned.map((row) => row.code));
  const rest = COUNTRY_ROWS.filter((row) => !pinnedSet.has(row.code));
  return [...pinned, ...rest].map((row) => ({
    value: row.en,
    label: row.zh,
    code: row.code,
    flag: flagOf(row.code),
  }));
})();

/**
 * 省级行政区候选（ip-api 的 regionName，英文）。
 * 只收录中国（含港澳台）+ 常见境外区域；其余国家允许手填兜底，
 * 因为 ip-api 的 regionName 粒度在各国差异很大，硬编码全集不现实。
 */
export const REGION_OPTIONS: Readonly<Record<string, readonly GeoOption[]>> = {
  China: [
    { value: 'Beijing', label: '北京' },
    { value: 'Shanghai', label: '上海' },
    { value: 'Tianjin', label: '天津' },
    { value: 'Chongqing', label: '重庆' },
    { value: 'Hebei', label: '河北' },
    { value: 'Shanxi', label: '山西' },
    { value: 'Liaoning', label: '辽宁' },
    { value: 'Jilin', label: '吉林' },
    { value: 'Heilongjiang', label: '黑龙江' },
    { value: 'Jiangsu', label: '江苏' },
    { value: 'Zhejiang', label: '浙江' },
    { value: 'Anhui', label: '安徽' },
    { value: 'Fujian', label: '福建' },
    { value: 'Jiangxi', label: '江西' },
    { value: 'Shandong', label: '山东' },
    { value: 'Henan', label: '河南' },
    { value: 'Hubei', label: '湖北' },
    { value: 'Hunan', label: '湖南' },
    { value: 'Guangdong', label: '广东' },
    { value: 'Hainan', label: '海南' },
    { value: 'Sichuan', label: '四川' },
    { value: 'Guizhou', label: '贵州' },
    { value: 'Yunnan', label: '云南' },
    { value: 'Shaanxi', label: '陕西' },
    { value: 'Gansu', label: '甘肃' },
    { value: 'Qinghai', label: '青海' },
    { value: 'Inner Mongolia', label: '内蒙古' },
    { value: 'Guangxi', label: '广西' },
    { value: 'Tibet', label: '西藏' },
    { value: 'Ningxia', label: '宁夏' },
    { value: 'Xinjiang', label: '新疆' },
  ],
  'United States': [
    { value: 'California', label: '加利福尼亚' },
    { value: 'New York', label: '纽约' },
    { value: 'Texas', label: '德克萨斯' },
    { value: 'Washington', label: '华盛顿' },
    { value: 'Florida', label: '佛罗里达' },
    { value: 'Virginia', label: '弗吉尼亚' },
    { value: 'Illinois', label: '伊利诺伊' },
  ],
  Japan: [
    { value: 'Tokyo', label: '东京' },
    { value: 'Osaka', label: '大阪' },
    { value: 'Hokkaido', label: '北海道' },
    { value: 'Fukuoka', label: '福冈' },
  ],
  Germany: [
    { value: 'Bavaria', label: '巴伐利亚' },
    { value: 'Hesse', label: '黑森' },
    { value: 'Berlin', label: '柏林' },
  ],
};

/** 国家候选（含 label 便于 el-select filterable 中文搜索） */
export function regionOptionsFor(country: string): readonly GeoOption[] {
  return REGION_OPTIONS[country] ?? [];
}

/** 展示文案：有中文名用「中文 (English)」，否则原样 */
export function geoDisplay(value: string): string {
  const hit = COUNTRY_OPTIONS.find((o) => o.value === value);
  return hit ? `${hit.label} (${hit.value})` : value;
}

/** 中文展示名（未收录的原样返回） */
export function countryLabel(value: string): string {
  return COUNTRY_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

/** ISO 码（自定义国家返回空串） */
export function countryCode(value: string): string {
  return COUNTRY_OPTIONS.find((o) => o.value === value)?.code ?? '';
}
