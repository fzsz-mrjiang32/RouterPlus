/**
 * 国家/地区候选表（v0.10.3）。
 *
 * 为什么需要它：WAF 地域规则原本是两个 `<el-input>` 手填 `country` / `region`，
 * 后端 `geoKey()` 做的是 `country|region` 小写全等匹配 —— 手填一个错字
 * （「中国大陆」vs「中国」、大小写、多余空格）整条规则就静默失效，
 * 而且界面上完全看不出来，属于最难排查的一类问题。
 *
 * 口径必须与 `ip-geo.ts` 返回的 `IpGeo.country` / `IpGeo.region` 一致：
 * 上游用的是 ip-api.com，其 `country` 字段返回**英文国家名**，
 * `regionName` 返回**英文一级行政区名**。所以候选表以英文名为准，
 * 中文名只作展示辅助，不参与匹配。
 */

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

/** 常用国家/地区（按使用频率排，覆盖绝大多数部署场景） */
export const COUNTRY_OPTIONS: readonly GeoOption[] = [
  { value: 'China', label: '中国', code: 'CN', flag: '🇨🇳' },
  { value: 'Hong Kong', label: '中国香港', code: 'HK', flag: '🇭🇰' },
  { value: 'Taiwan', label: '中国台湾', code: 'TW', flag: '🇹🇼' },
  { value: 'Macao', label: '中国澳门', code: 'MO', flag: '🇲🇴' },
  { value: 'United States', label: '美国', code: 'US', flag: '🇺🇸' },
  { value: 'Japan', label: '日本', code: 'JP', flag: '🇯🇵' },
  { value: 'South Korea', label: '韩国', code: 'KR', flag: '🇰🇷' },
  { value: 'Singapore', label: '新加坡', code: 'SG', flag: '🇸🇬' },
  { value: 'Russia', label: '俄罗斯', code: 'RU', flag: '🇷🇺' },
  { value: 'India', label: '印度', code: 'IN', flag: '🇮🇳' },
  { value: 'Vietnam', label: '越南', code: 'VN', flag: '🇻🇳' },
  { value: 'Thailand', label: '泰国', code: 'TH', flag: '🇹🇭' },
  { value: 'Malaysia', label: '马来西亚', code: 'MY', flag: '🇲🇾' },
  { value: 'Indonesia', label: '印度尼西亚', code: 'ID', flag: '🇮🇩' },
  { value: 'Philippines', label: '菲律宾', code: 'PH', flag: '🇵🇭' },
  { value: 'Germany', label: '德国', code: 'DE', flag: '🇩🇪' },
  { value: 'France', label: '法国', code: 'FR', flag: '🇫🇷' },
  { value: 'United Kingdom', label: '英国', code: 'GB', flag: '🇬🇧' },
  { value: 'Netherlands', label: '荷兰', code: 'NL', flag: '🇳🇱' },
  { value: 'Ukraine', label: '乌克兰', code: 'UA', flag: '🇺🇦' },
  { value: 'Brazil', label: '巴西', code: 'BR', flag: '🇧🇷' },
  { value: 'Canada', label: '加拿大', code: 'CA', flag: '🇨🇦' },
  { value: 'Australia', label: '澳大利亚', code: 'AU', flag: '🇦🇺' },
  { value: 'Turkey', label: '土耳其', code: 'TR', flag: '🇹🇷' },
  { value: 'Iran', label: '伊朗', code: 'IR', flag: '🇮🇷' },
  { value: 'Pakistan', label: '巴基斯坦', code: 'PK', flag: '🇵🇰' },
  { value: 'Bangladesh', label: '孟加拉国', code: 'BD', flag: '🇧🇩' },
  { value: 'Nigeria', label: '尼日利亚', code: 'NG', flag: '🇳🇬' },
  { value: 'South Africa', label: '南非', code: 'ZA', flag: '🇿🇦' },
  { value: 'Mexico', label: '墨西哥', code: 'MX', flag: '🇲🇽' },
  { value: 'Argentina', label: '阿根廷', code: 'AR', flag: '🇦🇷' },
  { value: 'Poland', label: '波兰', code: 'PL', flag: '🇵🇱' },
  { value: 'Spain', label: '西班牙', code: 'ES', flag: '🇪🇸' },
  { value: 'Italy', label: '意大利', code: 'IT', flag: '🇮🇹' },
  { value: 'Sweden', label: '瑞典', code: 'SE', flag: '🇸🇪' },
  { value: 'Switzerland', label: '瑞士', code: 'CH', flag: '🇨🇭' },
  { value: 'Romania', label: '罗马尼亚', code: 'RO', flag: '🇷🇴' },
  { value: 'Kazakhstan', label: '哈萨克斯坦', code: 'KZ', flag: '🇰🇿' },
];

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
