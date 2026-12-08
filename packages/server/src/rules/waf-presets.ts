/**
 * WAF 预设规则组（纯数据 + 纯函数，便于单测）。
 *
 * 设计要点：
 * - 预设只是"一组正则条件"的模板，落地后仍是普通 block 规则，用户可在规则页微调；
 * - 正则一律保守：引号 / 关键字必须同时出现才命中，避免把正常业务流量当攻击；
 * - condition DSL 的字段白名单要求 `query.<k>` 必须带具体键名，无法通配，
 *   因此 `query` 字段在这里没有可用映射（返回 null，由调用方跳过），
 *   `body` 映射为请求体 `reqBody`（DSL 里的 `body` 指响应体，WAF 要看请求体）；
 * - 条件 JSON 必须能通过 validateCondition，否则运行期会 fail-open 变成"拦所有请求"，
 *   所以字段映射是硬约束，任何新增 pattern 都要过 test/waf-presets.spec.ts 的校验。
 */

/** 单条匹配模式：字段 + 正则 */
export interface WafPattern {
  field: 'path' | 'query' | 'body' | 'header.user-agent';
  cmp: 'regex';
  value: string;
  flags?: string;
}

/** 一个预设组：多模式之间是"或"的关系（每模式落成一条独立规则） */
export interface WafPreset {
  key: 'sqli' | 'xss' | 'traversal' | 'exploit';
  name: string;
  description: string;
  patterns: WafPattern[];
}

/** 预设规则统一挂在这个分组下，便于在规则页整体查看 */
export const WAF_GROUP_NAME = 'WAF 预设';

/** 规则 note 里的预设标记：waf:<key>，用于幂等删除 / 统计 */
export const WAF_RULE_NOTE_PREFIX = 'waf:';

/** 预设规则的 priority 起点（排在用户规则之后，避免抢先生效） */
export const WAF_RULE_PRIORITY_BASE = 1000;

/** 单个预设最多落地的规则条数（防御性上限） */
export const WAF_MAX_PATTERNS = 8;

export const WAF_PRESETS: WafPreset[] = [
  {
    key: 'sqli',
    name: 'SQL 注入',
    description: '请求体或路径同时出现引号类符号与 SQL 关键字时拦截，避免误伤含单引号的正常文本',
    patterns: [
      {
        field: 'body',
        cmp: 'regex',
        flags: 'i',
        // 结构化特征：' or 1=1 / union select / /*…*/ / 引号或数字后的 -- 注释。
        // -- 必须紧跟在引号或数字之后才算 SQL 注释，否则 "hello -- world" 这类
        // 正常文案（破折号、markdown）会被误伤，实测已覆盖。
        value: "('|%27)\\s*(or|and)\\s+['\"\\d]|\\bunion\\s+(all\\s+)?select\\b|['\"\\d]\\s*--(\\s|$)|/\\*[\\s\\S]{0,40}\\*/",
      },
      {
        field: 'body',
        cmp: 'regex',
        flags: 'i',
        value: '\\b(select\\s+[\\s\\S]{0,120}\\s+from|union\\s+(all\\s+)?select|insert\\s+into|drop\\s+table|update\\s+[\\w"`]+\\s+set)\\b',
      },
      {
        field: 'path',
        cmp: 'regex',
        flags: 'i',
        // 注意：DSL 的 path 已归一化（不带前导斜杠），正则必须用 (^|\/) 定位
        value: '(%27|%22)\\s*(or|and)\\b',
      },
    ],
  },
  {
    key: 'xss',
    name: 'XSS 跨站脚本',
    description: '拦截请求体中的脚本标签 / 事件属性，以及路径里编码过的 script 片段',
    patterns: [
      { field: 'body', cmp: 'regex', flags: 'i', value: '<script|javascript:|<iframe' },
      { field: 'body', cmp: 'regex', flags: 'i', value: '\\son(error|load|click|mouseover|focus)\\s*=' },
      { field: 'path', cmp: 'regex', flags: 'i', value: '(%3cscript|javascript:)' },
    ],
  },
  {
    key: 'traversal',
    name: '目录穿越',
    description: '拦截 ../ 及其 URL 编码形式，以及常见的系统文件读取路径',
    patterns: [
      { field: 'path', cmp: 'regex', flags: 'i', value: '(\\.\\./|\\.\\.\\\\|%2e%2e%2f|%252e%252e%252f)' },
      // path 不带前导斜杠（normalizePath 已剥离），前缀必须用 (^|\/) 而不是 \/
      { field: 'path', cmp: 'regex', flags: 'i', value: '(^|\\/)(etc\\/passwd|proc\\/self\\/|windows\\/win\\.ini)' },
      { field: 'body', cmp: 'regex', flags: 'i', value: '(\\.\\./){3,}' },
    ],
  },
  {
    key: 'exploit',
    name: '漏洞探测',
    description: '拦截扫描器高频路径（.git、.env、phpMyAdmin、actuator 等），并排除控制台自身前缀',
    patterns: [
      // path 不带前导斜杠，actuator 用 (^|\/)(actuator)(\/|$) 三段定位
      { field: 'path', cmp: 'regex', flags: 'i', value: '(\\.git/config|\\.env$|wp-admin|phpmyadmin|(^|\\/)actuator(\\/|$)|\\.php$)' },
      // 控制台入口常写作 console/：用负向断言排除自身前缀，避免把自己拦掉。
      // 归一化后的 path 形如 _console/graphql，故断言里也不能带前导斜杠。
      { field: 'path', cmp: 'regex', flags: 'i', value: '^(?!_console(\\/|$)).*(^|\\/)console\\/' },
    ],
  },
];

/**
 * WAF 字段 → condition DSL 字段。
 * 返回 null 表示该字段在 DSL 白名单里没有等价写法（如通配 query），调用方必须跳过。
 */
export function toConditionField(field: WafPattern['field']): string | null {
  switch (field) {
    case 'path':
      return 'path';
    case 'body':
      // DSL 的 body 是响应体；WAF 要检查的是请求体
      return 'reqBody';
    case 'header.user-agent':
      return 'reqHeader.user-agent';
    case 'query':
      // query.<k> 必须带具体键名，无法表达"任意 query 参数"
      return null;
    default:
      return null;
  }
}

/** 该模式能否落成一条规则 */
export function isPatternUsable(pattern: WafPattern): boolean {
  const field = toConditionField(pattern.field);
  return field !== null && typeof pattern.value === 'string' && pattern.value.trim() !== '';
}

/** 生成一条规则的 condition JSON 文本；不可用时返回 null */
export function buildConditionJson(pattern: WafPattern): string | null {
  const field = toConditionField(pattern.field);
  if (!field) return null;
  const value = typeof pattern.value === 'string' ? pattern.value : '';
  if (value.trim() === '') return null;
  return JSON.stringify({ op: 'pred', field, cmp: 'regex', value, flags: pattern.flags ?? 'i' });
}

/** 规则名：`[WAF] SQL 注入 #1` */
export function buildRuleName(preset: WafPreset, index: number): string {
  return `[WAF] ${preset.name} #${index + 1}`;
}

/** 规则 note 里的预设标记 */
export function presetNote(key: WafPreset['key'] | string): string {
  return `${WAF_RULE_NOTE_PREFIX}${key}`;
}

/** 按 key 找预设 */
export function findPreset(key: string): WafPreset | null {
  const clean = typeof key === 'string' ? key.trim() : '';
  return WAF_PRESETS.find((p) => p.key === clean) ?? null;
}

/** 可落地为规则的模式（过滤掉 DSL 表达不了的字段） */
export function usablePatterns(preset: WafPreset): WafPattern[] {
  return preset.patterns.filter((p) => isPatternUsable(p)).slice(0, WAF_MAX_PATTERNS);
}
