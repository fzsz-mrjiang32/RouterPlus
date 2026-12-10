/**
 * 流量筛选器的共享类型与常量（v0.11.7）。
 *
 * 从 TrafficFilterBar.vue 里拆出来：`<script setup>` 不允许 export，
 * 父组件（TrafficView）又要复用 FilterField / FilterCond / RangeKey 这几个类型。
 */

/** 支持的筛选字段（key 与 TrafficFilter 的落库口径一一对应） */
export type FilterField =
  | 'path'
  | 'status'
  | 'method'
  | 'kind'
  | 'userName'
  | 'deviceId'
  | 'hitRuleId'
  | 'clientIp'
  | 'siteName'
  | 'id'
  | 'banned';

export interface FilterCond {
  field: FilterField;
  /** 状态码等文本输入用 string；banned 用 '' / only / all / hide */
  value: string;
}

/** 时间范围：all=全部（默认）；custom=弹窗里手填起止时间 */
export type RangeKey = '1h' | '24h' | '7d' | '30d' | 'all' | 'custom';

export const RANGE_OPTIONS: ReadonlyArray<{ key: RangeKey; labelKey: string }> = [
  { key: '1h', labelKey: 'traffic.range1h' },
  { key: '24h', labelKey: 'traffic.range24h' },
  { key: '7d', labelKey: 'traffic.range7d' },
  { key: '30d', labelKey: 'traffic.range30d' },
  { key: 'all', labelKey: 'traffic.rangeAll' },
  { key: 'custom', labelKey: 'traffic.rangeCustom' },
];

/** 预设范围对应的小时数；all / custom 为 0（不加 from 条件） */
export const RANGE_HOURS: Record<RangeKey, number> = {
  '1h': 1,
  '24h': 24,
  '7d': 24 * 7,
  '30d': 24 * 30,
  all: 0,
  custom: 0,
};
